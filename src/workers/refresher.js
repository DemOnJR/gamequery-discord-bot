'use strict';

const store = require('../lib/store');
const servers = require('../lib/servers');
const templates = require('../lib/templates');
const embeds = require('../lib/embeds');
const entitlement = require('../lib/entitlement');
const live = require('../commands/live');
const { alone, briefly } = require('../lib/background');
const { SURE_AFTER, REFUSED_RETRY_MINUTES, isGone, isRefused, nullIfGone } = require('../lib/discordErrors');
const config = require('../config');

/*
  Renames counter channels and rewrites live messages.

  Two Discord limits shape this loop:

    - A channel rename is limited to twice per ten minutes PER CHANNEL, and the
      limit is not returned as a normal 429 you can retry: the request simply
      hangs in a queue. So a rename is only spent when the rendered name is
      actually different from the last one written, and no other is sent for the
      same channel while one is waiting.
    - Editing a message has no such limit, but a message that has been deleted
      returns 10008 forever. Such a row is dropped after a few of these answers
      in a row rather than retried until the end of time.

  Nothing else drops a row. While Discord has trouble, or the bot may not change a
  channel, the row stays: people set it up, and it goes on as soon as that is over.
*/

function dueForRefresh(lastUpdatedAt, refreshMinutes) {
  if (!lastUpdatedAt) {
    return true;
  }

  const ageMs = Date.now() - new Date(lastUpdatedAt).getTime();
  return ageMs >= refreshMinutes * 60 * 1000;
}

/*
  Whether a channel or message should keep its last value for now, because the data
  of one of its servers is missing and probably back in a minute.

  It is not marked as updated, so the next tick tries again. After as long as a
  reading may be old the wait is over, and it shows that there is no data.
*/
function shouldWait(row, itsServers, snapshots, refreshMinutes) {
  if (!row.last_updated_at || !itsServers.some(({ address }) => servers.isShortGap(snapshots.get(address)))) {
    return false;
  }

  const overdueMs = Date.now() - new Date(row.last_updated_at).getTime() - refreshMinutes * 60 * 1000;
  return overdueMs < config.maxServerAgeSeconds * 1000;
}

/*
  Whether Discord keeps refusing a row, so that asking every minute is pointless. The
  database sets updated_at whenever a row changes, and counting a refusal changes it.
*/
function isResting(row) {
  return row.fail_streak >= SURE_AFTER && !dueForRefresh(row.updated_at, REFUSED_RETRY_MINUTES);
}

/*
  Changes one channel or message, unless its last change is still waiting.

  Only refusals are counted, and only "it does not exist" drops the row, once Discord has
  refused it several times in a row. A timeout, a server error or trouble of our own proves
  nothing: the row is still due, so the next tick tries again.
*/
async function update(what, { change, count, drop }) {
  const handle = async (error) => {
    if (!isRefused(error)) {
      throw error;
    }

    const streak = await count();
    console.error(`[refresher] ${what} refused (${streak}): ${error.message}`);

    if (isGone(error) && streak >= SURE_AFTER) {
      await drop();
      console.log(`[refresher] dropped ${what}: it was deleted`);
    }
  };

  await briefly(
    alone(what, () => change().catch(handle))
      .catch((error) => console.error(`[refresher] ${what} has to wait: ${error.message}`))
  );
}

async function refreshGuild(client, guildRow) {
  const guildId = guildRow.guild_id;
  const plan = await entitlement.getGuildPlan(guildId);

  const guild = client.guilds.cache.get(guildId)
    || await client.guilds.fetch(guildId).catch(nullIfGone);

  if (!guild) {
    // The bot is no longer in this guild; stop doing work for it.
    await entitlement.markGuildLeft(guildId);
    return;
  }

  if (guild.available === false) {
    // Discord itself says that it has trouble with this guild right now.
    return;
  }

  /*
    Over-limit rows are skipped rather than deleted when a guild drops to Free.
    Deleting would destroy configuration the moment a card expires; skipping
    means resubscribing brings everything back exactly as it was.
  */
  const isDue = (row) => dueForRefresh(row.last_updated_at, plan.limits.refreshMinutes) && !isResting(row);
  const counters = (await store.listCounters(guildId)).slice(0, plan.limits.counterChannels).filter(isDue);
  const messages = (await store.listStatusMessages(guildId)).slice(0, plan.limits.statusMessages).filter(isDue);

  if (counters.length === 0 && messages.length === 0) {
    return;
  }

  const tracked = await store.listTracked(guildId);
  const snapshots = await servers.getTrackedSnapshots(tracked);

  await refreshCounters(guild, plan, counters, tracked, snapshots);
  await refreshMessages(guild, plan, messages, tracked, snapshots);
}

async function refreshCounters(guild, plan, counters, tracked, snapshots) {
  const trackedById = new Map(tracked.map((row) => [Number(row.id), row]));

  for (const row of counters) {
    const target = row.tracked_server_id ? trackedById.get(Number(row.tracked_server_id)) : null;

    if (row.tracked_server_id && !target) {
      await store.dropCounter(row.id);
      continue;
    }

    if (shouldWait(row, target ? [target] : tracked, snapshots, plan.limits.refreshMinutes)) {
      continue;
    }

    const name = target
      ? templates.renderServerTemplate(row.name_template, snapshots.get(target.address), target)
      : templates.renderTotalTemplate(row.name_template, snapshots, tracked);

    if (name === row.last_rendered_name && !row.fail_streak) {
      // Nothing changed, so no rename is spent. Still stamp the row so the
      // next tick does not recompute it immediately. After a refusal one is
      // spent anyway, because only Discord knows whether it works again.
      await store.touchCounter(row.id, name);
      continue;
    }

    await update(`counter ${row.channel_id}`, {
      change: async () => {
        const channel = guild.channels.cache.get(row.channel_id)
          || await guild.channels.fetch(row.channel_id);

        await channel.setName(name, 'GameQuery live player count');
        await store.touchCounter(row.id, name);

        if (config.debug) {
          console.log(`[refresher] renamed ${row.channel_id} to "${name}"`);
        }
      },
      count: () => store.failCounter(row.id),
      drop: () => store.dropCounter(row.id),
    });
  }
}

function buildMessage(guild, plan, row, target, tracked, snapshots) {
  if (!target) {
    return { embeds: [embeds.serverListEmbed(tracked, snapshots, { title: `${guild.name} servers` })] };
  }

  const snapshot = snapshots.get(target.address);

  if (row.mode === 'graph') {
    /*
      A graph range the guild no longer has (Pro lapsed on a 30d message)
      falls back to the widest range the current plan does allow, rather
      than either failing forever or silently keeping a Pro feature.
    */
    const requested = row.graph_range || '24h';
    const range = plan.limits.graphRanges.includes(requested)
      ? requested
      : plan.limits.graphRanges[plan.limits.graphRanges.length - 1];

    return live.buildGraphMessage(target, snapshot, range, plan);
  }

  const embed = embeds.serverEmbed(snapshot, { game: target.game });
  embed.setFooter({ text: `Updates every ${plan.limits.refreshMinutes} min - gamequery.dev` });
  return { embeds: [embed] };
}

async function refreshMessages(guild, plan, messages, tracked, snapshots) {
  const trackedById = new Map(tracked.map((row) => [Number(row.id), row]));

  for (const row of messages) {
    // A list shows every server of the guild, everything else exactly one.
    const isList = row.mode === 'list' || !row.tracked_server_id;
    const target = isList ? null : trackedById.get(Number(row.tracked_server_id));

    if (!isList && (!target || (row.mode === 'graph' && !target.server_id))) {
      await store.dropStatusMessage(row.id);
      continue;
    }

    if (shouldWait(row, target ? [target] : tracked, snapshots, plan.limits.refreshMinutes)) {
      continue;
    }

    await update(`live message ${row.message_id}`, {
      change: async () => {
        const channel = guild.channels.cache.get(row.channel_id)
          || await guild.channels.fetch(row.channel_id);
        const message = await channel.messages.fetch(row.message_id);

        await message.edit(await buildMessage(guild, plan, row, target, tracked, snapshots));
        await store.touchStatusMessage(row.id);
      },
      count: () => store.failStatusMessage(row.id),
      drop: () => store.dropStatusMessage(row.id),
    });
  }
}

async function tick(client) {
  const guilds = await entitlement.proFirst(await store.guildsWithWork());

  for (const guildRow of guilds) {
    try {
      // The last run may still be busy with this guild. Both would write the same values.
      await alone(`guild ${guildRow.guild_id}`, () => refreshGuild(client, guildRow));
    } catch (error) {
      console.error(`[refresher] guild ${guildRow.guild_id} failed: ${error.message}`);
    }
  }

  return { guilds: guilds.length };
}

module.exports = { tick, dueForRefresh };
