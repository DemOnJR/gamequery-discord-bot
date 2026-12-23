'use strict';

const db = require('./db');
const hosted = require('./hosted');
const config = require('../config');

/*
  What a guild may use. A bot you run yourself has nothing to sell you: you bring
  the API key and the hosting, so every feature is on.
*/
async function getGuildPlan(guildId) {
  if (hosted) {
    return hosted.plans.getGuildPlan(guildId);
  }

  return { isPro: true, limits: config.plans.PRO };
}

// Keeps the rows of guilds whose plan includes alerts and scheduled reports.
async function onlyPro(rows) {
  if (!hosted) {
    return rows;
  }

  const guilds = await hosted.plans.getProGuilds();
  return rows.filter((row) => guilds.has(row.guild_id));
}

async function proFirst(rows) {
  if (!hosted) {
    return rows;
  }

  const guilds = await hosted.plans.getProGuilds();
  return rows.slice().sort((a, b) => guilds.has(b.guild_id) - guilds.has(a.guild_id));
}

// Discord does not tell the name of a guild it has trouble with. The known one stays then.
async function ensureGuild(guild) {
  await db.query(
    `INSERT INTO discord_guilds (guild_id, guild_name, joined_at, left_at)
     VALUES ($1, $2, NOW(), NULL)
     ON CONFLICT (guild_id) DO UPDATE
       SET guild_name = COALESCE(NULLIF(EXCLUDED.guild_name, ''), discord_guilds.guild_name),
           left_at = NULL`,
    [String(guild.id), String(guild.name || '').slice(0, 255)]
  );
}

async function markGuildLeft(guildId) {
  await db.query(
    'UPDATE discord_guilds SET left_at = NOW() WHERE guild_id = $1',
    [String(guildId)]
  );
}

module.exports = { getGuildPlan, onlyPro, proFirst, ensureGuild, markGuildLeft };
