'use strict';

const crypto = require('crypto');
const { EmbedBuilder } = require('discord.js');
const db = require('../lib/db');
const store = require('../lib/store');
const servers = require('../lib/servers');
const entitlement = require('../lib/entitlement');
const embeds = require('../lib/embeds');
const games = require('../lib/games');
const { alone, inProgress } = require('../lib/background');
const { once } = require('../lib/once');
const { nullIfGone } = require('../lib/discordErrors');

/*
  Alerts fire on a TRANSITION, never on a state.

  last_state holds what the alert saw on its previous pass. An offline alert
  fires when the state goes online -> offline, not on every pass while the
  server is down, which is why a dead server does not produce a message every
  two minutes for a week. The first pass after an alert is created records the
  state without firing, so adding an alert to an already-offline server does
  not immediately ping the room about something the room already knows.

  Having no data is not a state. The alert is skipped then and keeps what it saw
  last, so a gap in the data pings nobody, and a server that really went down
  during the gap is still reported once the data is back.

  A message that is due but cannot be sent yet is not lost either. The new state is
  only saved once the message is out, so the next pass tries again for as long as
  there is still something to report. That is also why a pass leaves out an alert
  whose message is still on its way: it would see the same change and send it again.
*/

function mapFingerprint(map) {
  return crypto.createHash('sha1').update(String(map)).digest('hex').slice(0, 16);
}

/*
  Whether there is something to compare with the last pass.

  A server that was up a moment ago and now has no record of ever answering was not
  seen going down, so that says nothing.
*/
function canJudge(alert, snapshot) {
  const startedOver = alert.last_state === 'up' && snapshot && snapshot.offline && !snapshot.lastOnlineAt;

  return servers.isDefinite(snapshot) && !startedOver;
}

function currentState(alert, snapshot) {
  if (!servers.isDefinite(snapshot)) {
    return 'unknown';
  }

  switch (alert.alert_type) {
    case 'offline':
    case 'online':
      return snapshot.online ? 'up' : 'down';

    case 'players_above':
      if (!snapshot.online || snapshot.players === null) {
        return 'unknown';
      }
      return snapshot.players > Number(alert.threshold) ? 'above' : 'below';

    case 'players_below':
      if (!snapshot.online || snapshot.players === null) {
        return 'unknown';
      }
      return snapshot.players < Number(alert.threshold) ? 'below' : 'above';

    case 'full':
      if (!snapshot.online || snapshot.players === null || !snapshot.maxPlayers) {
        return 'unknown';
      }
      return snapshot.players >= snapshot.maxPlayers ? 'full' : 'space';

    case 'map_change':
      /*
        last_state is VARCHAR(32) and Postgres ERRORS rather than truncates on
        overflow, so a long map name ("cs_assault_winter_extended_v3_final")
        would throw on every alert tick forever. A short hash of the map is
        stored instead: the comparison only needs to detect "different from
        last time", never to reproduce the name.
      */
      return snapshot.online && snapshot.map ? `map:${mapFingerprint(snapshot.map)}` : 'unknown';

    default:
      return 'unknown';
  }
}

function shouldFire(alert, previous, next) {
  if (previous === null || previous === undefined || previous === 'unknown' || next === 'unknown') {
    return false;
  }

  if (previous === next) {
    return false;
  }

  switch (alert.alert_type) {
    case 'offline':
      return previous === 'up' && next === 'down';
    case 'online':
      return previous === 'down' && next === 'up';
    case 'players_above':
      return next === 'above';
    case 'players_below':
      return next === 'below';
    case 'full':
      return next === 'full';
    case 'map_change':
      return next.startsWith('map:');
    default:
      return false;
  }
}

function inCooldown(alert) {
  if (!alert.last_fired_at || !alert.cooldown_minutes) {
    return false;
  }

  const ageMinutes = (Date.now() - new Date(alert.last_fired_at).getTime()) / 60000;
  return ageMinutes < Number(alert.cooldown_minutes);
}

function buildEmbed(alert, snapshot) {
  const name = embeds.safeValue(alert.label || (snapshot && snapshot.name) || alert.address, 120);
  const embed = new EmbedBuilder()
    .setTimestamp(new Date())
    .setFooter({ text: `${alert.address} - gamequery.dev` });

  switch (alert.alert_type) {
    case 'offline':
      embed.setColor(embeds.COLORS.offline)
        .setTitle(`🔴 ${name} went offline`)
        .setDescription('No recent answer from this server.');
      break;

    case 'online':
      embed.setColor(embeds.COLORS.online)
        .setTitle(`🟢 ${name} is back online`)
        .setDescription(`Answering again with **${embeds.playersText(snapshot)}** players.`);
      break;

    case 'players_above':
      embed.setColor(embeds.COLORS.online)
        .setTitle(`📈 ${name} passed ${alert.threshold} players`)
        .setDescription(`Now **${embeds.playersText(snapshot)}** on ${snapshot && snapshot.map ? `\`${embeds.safeCode(snapshot.map, 60)}\`` : 'the current map'}.`);
      break;

    case 'players_below':
      embed.setColor(embeds.COLORS.stale)
        .setTitle(`📉 ${name} dropped below ${alert.threshold} players`)
        .setDescription(`Now **${embeds.playersText(snapshot)}**.`);
      break;

    case 'full':
      embed.setColor(embeds.COLORS.stale)
        .setTitle(`🔥 ${name} is full`)
        .setDescription(`**${embeds.playersText(snapshot)}** with no free slots.`);
      break;

    case 'map_change':
      embed.setColor(embeds.COLORS.neutral)
        .setTitle(`🗺 ${name} changed map`)
        .setDescription(`Now on \`${embeds.safeCode(snapshot && snapshot.map, 60)}\` with **${embeds.playersText(snapshot)}** players.`);
      break;

    default:
      embed.setColor(embeds.COLORS.neutral).setTitle(name);
  }

  if (snapshot) {
    embed.addFields({ name: 'Connect', value: `\`${embeds.safeCode(snapshot.connect || alert.address, 100)}\``, inline: true });
    embed.addFields({ name: 'Game', value: games.gameName(alert.game), inline: true });
  }

  return embed;
}

async function loadActiveAlerts() {
  const rows = await db.rows(
    `SELECT a.*, t.address, t.game, t.label
     FROM discord_alerts a
     JOIN discord_tracked_servers t ON t.id = a.tracked_server_id
     JOIN discord_guilds g ON g.guild_id = a.guild_id
     WHERE a.is_active = TRUE
       AND g.left_at IS NULL
     ORDER BY a.guild_id, a.id`
  );

  // A plan that ends stops the pings without needing anything deleted.
  return entitlement.onlyPro(rows);
}

// Trouble is only logged. The state stays as it was then, so the next pass tries again.
async function send(client, alert, snapshot, next) {
  try {
    const guild = client.guilds.cache.get(alert.guild_id)
      || await client.guilds.fetch(alert.guild_id);

    if (guild.available === false) {
      // Discord itself says that it has trouble with this guild right now.
      return;
    }

    const channel = guild.channels.cache.get(alert.channel_id)
      || await guild.channels.fetch(alert.channel_id).catch(nullIfGone);

    if (!channel || typeof channel.send !== 'function') {
      await store.deactivateAlert(alert.id);
      console.log(`[alerts] deactivated alert ${alert.id}: channel ${alert.channel_id} unusable`);
      return;
    }

    await channel.send({
      content: alert.mention_role_id ? `<@&${alert.mention_role_id}>` : undefined,
      embeds: [buildEmbed(alert, snapshot)],
      allowedMentions: alert.mention_role_id ? { roles: [alert.mention_role_id] } : { parse: [] },
      ...once('alert', alert.id, alert.last_fired_at, next),
    });

    await store.setAlertState(alert.id, next, true);
  } catch (error) {
    console.error(`[alerts] send failed for alert ${alert.id}: ${error.message}`);
  }
}

const keyOf = (alert) => `alert ${alert.id}`;

/*
  Starts the messages that are due and returns them. It does not wait for them, because one
  channel that does not answer must not make all the other alerts late.
*/
async function startDue(client) {
  // Asked before the alerts are read. What is saved about these is older than their message.
  const onTheirWay = inProgress();
  const alerts = (await loadActiveAlerts()).filter((alert) => !onTheirWay.has(keyOf(alert)));

  if (alerts.length === 0) {
    return [];
  }

  const snapshots = await servers.getTrackedSnapshots(alerts);
  const messages = [];

  for (const alert of alerts) {
    const snapshot = snapshots.get(alert.address);

    if (!canJudge(alert, snapshot)) {
      continue;
    }

    const next = currentState(alert, snapshot);
    const previous = alert.last_state;

    if (!shouldFire(alert, previous, next)) {
      if (next !== previous) {
        await store.setAlertState(alert.id, next, false);
      }
      continue;
    }

    if (inCooldown(alert)) {
      continue;
    }

    messages.push(alone(keyOf(alert), () => send(client, alert, snapshot, next)));
  }

  return messages;
}

async function tick(client) {
  // Only finding out what is due has to be alone. A message can take longer than the pause
  // between two passes.
  const messages = await alone('alerts', () => startDue(client));
  await Promise.all(messages || []);
}

module.exports = { tick, currentState, shouldFire };
