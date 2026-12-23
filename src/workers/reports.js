'use strict';

const store = require('../lib/store');
const entitlement = require('../lib/entitlement');
const reports = require('../lib/reports');
const { alone } = require('../lib/background');
const { once } = require('../lib/once');
const { nullIfGone } = require('../lib/discordErrors');

/*
  Sends the scheduled summaries that are due.

  The "is it due" decision lives in SQL (store.dueReports) rather than here, so
  the same comparison against last_sent_at both selects the report and prevents
  a second copy after a restart mid-hour. Two runs at the same time would still
  both find it due, so there is only one.
*/
async function sendDue(client) {
  const due = await entitlement.onlyPro(await store.dueReports());

  if (due.length === 0) {
    return { sent: 0 };
  }

  let sent = 0;

  for (const row of due) {
    try {
      const guild = client.guilds.cache.get(row.guild_id)
        || await client.guilds.fetch(row.guild_id);

      if (guild.available === false) {
        // Discord itself says that it has trouble with this guild right now.
        continue;
      }

      const channel = guild.channels.cache.get(row.channel_id)
        || await guild.channels.fetch(row.channel_id).catch(nullIfGone);

      if (!channel || typeof channel.send !== 'function') {
        // The channel is gone. Stamping it as sent stops the bot retrying the same
        // impossible send every few minutes for the rest of the hour.
        await store.markReportSent(row.id);
        console.log(`[reports] report ${row.id}: channel ${row.channel_id} unusable, skipped`);
        continue;
      }

      const built = await reports.build(guild, row.cadence);

      if (!built) {
        await store.markReportSent(row.id);
        continue;
      }

      await channel.send({
        content: row.mention_role_id ? `<@&${row.mention_role_id}>` : undefined,
        embeds: [built.embed],
        files: built.files,
        allowedMentions: row.mention_role_id ? { roles: [row.mention_role_id] } : { parse: [] },
        ...once('report', row.id, row.last_sent_at),
      });

      await store.markReportSent(row.id);
      sent += 1;
    } catch (error) {
      console.error(`[reports] report ${row.id} failed: ${error.message}`);
      // Deliberately NOT stamped: a transient failure should retry inside the
      // same hour rather than silently skipping the day.
    }
  }

  return { sent };
}

const tick = (client) => alone('reports', () => sendDue(client));

module.exports = { tick };
