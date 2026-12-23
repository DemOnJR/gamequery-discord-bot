'use strict';

const store = require('../lib/store');
const servers = require('../lib/servers');
const history = require('../lib/history');
const config = require('../config');

/*
  Records one player-count sample for every server any live guild tracks. It
  reads what GameQuery already knows rather than querying anything itself, so a
  hundred guilds tracking the same popular server cost one read, not a hundred
  queries.
*/
async function tick() {
  const tracked = (await store.allActiveTrackedServers()).filter((row) => row.server_id);

  if (tracked.length === 0) {
    return { sampled: 0 };
  }

  const snapshots = await servers.getTrackedSnapshots(tracked);

  const entries = tracked
    .map((row) => ({ row, snapshot: snapshots.get(row.address) }))
    // Without an answer there is nothing to record. A gap in the graph is honest;
    // an offline sample would be downtime that never happened.
    .filter(({ snapshot }) => servers.isDefinite(snapshot))
    .map(({ row, snapshot }) => ({
      serverId: Number(row.server_id),
      players: snapshot.online && snapshot.players !== null ? snapshot.players : 0,
      maxPlayers: snapshot.maxPlayers,
      online: snapshot.online,
    }));

  const sampled = await history.recordSamples(entries);

  if (config.debug) {
    console.log(`[sampler] recorded ${sampled} samples across ${tracked.length} tracked servers`);
  }

  return { sampled };
}

module.exports = { tick };
