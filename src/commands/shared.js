'use strict';

const { PermissionFlagsBits, MessageFlags } = require('discord.js');
const entitlement = require('../lib/entitlement');
const hosted = require('../lib/hosted');
const store = require('../lib/store');
const games = require('../lib/games');
const embeds = require('../lib/embeds');
const { SURE_AFTER, REFUSED_RETRY_MINUTES } = require('../lib/discordErrors');
const config = require('../config');

const EPHEMERAL = MessageFlags.Ephemeral;

// Put behind what takes the Pro plan. A bot you run yourself has all of it.
const PRO_MARK = hosted ? ' (Pro)' : '';

const RANGE_CHOICES = [
  { name: 'Last 24 hours', value: '24h' },
  { name: `Last 7 days${PRO_MARK}`, value: '7d' },
  { name: `Last 30 days${PRO_MARK}`, value: '30d' },
  { name: `Last 90 days${PRO_MARK}`, value: '90d' },
];

function isManager(interaction) {
  return Boolean(
    interaction.memberPermissions
    && interaction.memberPermissions.has(PermissionFlagsBits.ManageGuild)
  );
}

async function requireManager(interaction) {
  if (isManager(interaction)) {
    return true;
  }

  await interaction.reply({
    content: 'That command needs the **Manage Server** permission.',
    flags: EPHEMERAL,
  });

  return false;
}

async function requireGuild(interaction) {
  if (interaction.inGuild()) {
    return true;
  }

  await interaction.reply({
    content: 'Run this in a server, not in a DM.',
    flags: EPHEMERAL,
  });

  return false;
}

async function getPlan(interaction) {
  await entitlement.ensureGuild(interaction.guild);
  return entitlement.getGuildPlan(interaction.guildId);
}

async function denyWithUpsell(interaction, reason, plan) {
  // With Pro this is simply the limit, and there is nothing left to offer.
  const payload = plan.isPro ? { content: reason } : { embeds: [embeds.upsellEmbed(reason, plan)] };

  if (interaction.deferred || interaction.replied) {
    await interaction.editReply(payload);
  } else {
    await interaction.reply({ ...payload, flags: EPHEMERAL });
  }
}

/*
  For the lists of counters and live messages. One that Discord refuses to change is kept,
  so the list has to say why it stands still.
*/
function refusedNote(row, permissions) {
  return row.fail_streak >= SURE_AFTER
    ? `\n ⚠️ Discord does not let me change it. Usually a permission is missing in that channel itself: ${permissions}. `
      + `I try again every ${REFUSED_RETRY_MINUTES} minutes.`
    : '';
}

/*
  The message of a bot can name every role, but Discord only notifies one that everybody may
  mention, unless the bot may mention all roles. A new role is not like that, so whoever wants
  a ping has to know. And @everyone is not pinged as a role at all.
*/
function silentPingNote(interaction, role, permissions) {
  if (role && role.id === interaction.guildId) {
    return `\n⚠️ I can only ping single roles, so Discord will not notify ${role}. Choose another role for that.`;
  }

  if (!role || role.mentionable || permissions.has(PermissionFlagsBits.MentionEveryone)) {
    return '';
  }

  return `\n⚠️ Discord will not notify ${role} yet. Turn on **Allow anyone to @mention this role** in the settings `
    + 'of the role, or give me the permission **Mention @everyone, @here, and All Roles**.';
}

/*
  Autocomplete over the game catalogue. Discord gives 3 seconds and accepts at
  most 25 choices, so this stays a pure in-memory search.
*/
async function gameAutocomplete(interaction) {
  const focused = interaction.options.getFocused();
  const matches = games.search(focused, 25);

  await interaction.respond(
    matches.map((game) => ({
      name: `${game.name} (${game.id})`.slice(0, 100),
      value: game.id,
    }))
  );
}

/*
  Autocomplete over the servers this guild already tracks, so nobody has to
  retype an ip:port they already gave the bot once.
*/
async function trackedAutocomplete(interaction) {
  if (!interaction.inGuild()) {
    await interaction.respond([]);
    return;
  }

  const focused = String(interaction.options.getFocused() || '').toLowerCase();
  const tracked = await store.listTracked(interaction.guildId);

  const matches = tracked
    .filter((row) => {
      if (!focused) {
        return true;
      }
      return row.address.includes(focused)
        || String(row.label || '').toLowerCase().includes(focused)
        || row.game.toLowerCase().includes(focused);
    })
    .slice(0, 25);

  await interaction.respond(
    matches.map((row) => ({
      name: `${row.label || row.address} - ${games.gameName(row.game)}`.slice(0, 100),
      value: String(row.id),
    }))
  );
}

async function resolveTracked(interaction, value) {
  const tracked = await store.getTracked(interaction.guildId, value);
  return tracked;
}

function planFooter(plan) {
  return plan.isPro
    ? 'Pro'
    : `Free plan - ${config.proUpgradeUrl || `${config.siteUrl}/dashboard/billing`}`;
}

module.exports = {
  EPHEMERAL,
  PRO_MARK,
  RANGE_CHOICES,
  isManager,
  requireManager,
  requireGuild,
  getPlan,
  denyWithUpsell,
  refusedNote,
  silentPingNote,
  gameAutocomplete,
  trackedAutocomplete,
  resolveTracked,
  planFooter,
};
