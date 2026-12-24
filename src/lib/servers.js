'use strict';

const net = require('net');
const db = require('./db');
const store = require('./store');
const source = require('./source');
const games = require('./games');
const config = require('../config');

const IP_PORT = /^(\d{1,3}\.){3}\d{1,3}:\d{1,5}$/;

// Nobody can reach these from the internet: private networks, the computer itself, multicast and reserved.
const UNREACHABLE = /^(0|10|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])|127|169\.254|172\.(1[6-9]|2\d|3[01])|192\.168|22[4-9]|2[3-5]\d)\./;

function normalizeAddress(value) {
  return String(value || '').trim().toLowerCase();
}

/*
  The API only accepts dotted-quad IP:port that can be reached from the internet, so
  a hostname or a private address typed into Discord would be silently dropped rather
  than checked. Rejecting it here, with the reason, beats accepting a server that
  will never come online.
*/
function validateAddress(value) {
  const address = normalizeAddress(value);

  if (!address) {
    return { ok: false, reason: 'Enter an address as `ip:port`, for example `203.0.113.10:27015`.' };
  }

  if (!IP_PORT.test(address)) {
    return {
      ok: false,
      reason: 'That address is not in `ip:port` form. Use the numeric IP and the **query** port, not a domain name.',
    };
  }

  const [ip, portRaw] = address.split(':');

  if (!net.isIPv4(ip)) {
    return { ok: false, reason: 'That is not a valid IP address. Each part is a number from 0 to 255, without an extra 0 in front.' };
  }

  if (UNREACHABLE.test(ip)) {
    return { ok: false, reason: 'That is a private address, so nobody can reach it from the internet. Use the public IP of the server.' };
  }

  const port = Number(portRaw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { ok: false, reason: 'That port is outside 1-65535.' };
  }

  return { ok: true, address };
}

/*
  The bot's own server registry.

  History is keyed on gq_servers.id rather than on a guild, so two Discord
  servers watching the same address share one history and it survives an
  untrack.
*/
async function ensureTracked(gameId, address) {
  const game = String(gameId);
  const normalized = normalizeAddress(address);

  await db.query(
    `INSERT INTO gq_servers (game, address)
     VALUES ($1, $2)
     ON CONFLICT (game, address) DO NOTHING`,
    [game, normalized]
  );

  const row = await db.one(
    'SELECT id FROM gq_servers WHERE game = $1 AND address = $2',
    [game, normalized]
  );

  // Asking about an address for the first time is also what registers it with
  // GameQuery, so it starts being checked.
  await source.fetchRaw([{ game, address: normalized }]).catch((error) => {
    console.error(`[servers] could not register ${normalized}: ${error.message}`);
  });

  return row ? Number(row.id) : null;
}

function parseUpdatedAt(value) {
  if (!value) {
    return null;
  }

  // The payload stamps "YYYY-MM-DD HH:MM:SS" in UTC with no zone marker.
  const isoish = String(value).trim().replace(' ', 'T');
  const withZone = /[zZ]|[+-]\d{2}:?\d{2}$/.test(isoish) ? isoish : `${isoish}Z`;
  const parsed = new Date(withZone);

  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function toInt(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.max(0, Math.round(parsed)) : null;
}

/*
  Normalises one raw payload into the shape the rest of the bot uses.

  At most one of these is true:

    online       there is a fresh reading
    offline      GameQuery checked the server and it does not answer
    stale        it used to answer, but there is no fresh reading
    unavailable  no data about it could be fetched

  None of them means that the server has not been checked yet.

  Only `offline` says that a server is down. A gap in the data is kept apart from
  it on purpose, because it must never alert anyone or count as downtime.
*/
function buildSnapshot(address, payload, game) {
  const snapshot = {
    address,
    game: game || null,
    name: null,
    map: null,
    players: null,
    maxPlayers: null,
    bots: null,
    ping: null,
    connect: address,
    version: null,
    passworded: null,
    playerNames: [],
    updatedAt: null,
    online: false,
    offline: false,
    stale: false,
    unavailable: false,
    known: false,
    lastOnlineAt: null,
    lastProbeAt: null,
  };

  if (!payload || typeof payload !== 'object') {
    snapshot.unavailable = true;
    return snapshot;
  }

  // Sent for every address, with or without a reading. When it is missing the
  // API could not look the server up, which says nothing about the server.
  const checks = payload._updater && typeof payload._updater === 'object' ? payload._updater : null;
  if (checks) {
    snapshot.lastProbeAt = parseUpdatedAt(checks.last_probe_at);
    snapshot.lastOnlineAt = parseUpdatedAt(checks.last_online_at);
  }

  const updatedAt = parseUpdatedAt(payload.updated);
  const ageSeconds = updatedAt ? (Date.now() - updatedAt.getTime()) / 1000 : Infinity;
  const fresh = ageSeconds <= config.maxServerAgeSeconds;

  snapshot.updatedAt = updatedAt;
  snapshot.name = payload.name || null;
  snapshot.map = payload.map || null;
  snapshot.maxPlayers = toInt(payload.maxplayers);
  snapshot.version = payload.version || null;
  snapshot.passworded = typeof payload.password === 'boolean' ? payload.password : null;
  snapshot.connect = payload.connect || address;
  snapshot.bots = Array.isArray(payload.bots)
    ? payload.bots.length
    : toInt(payload.raw && payload.raw.numbots);

  const numplayers = toInt(payload.numplayers);
  if (numplayers !== null) {
    snapshot.players = numplayers;
  }

  const ping = toInt(payload.ping);
  if (ping !== null) {
    snapshot.ping = ping;
  }

  const rawPlayers = Array.isArray(payload.players) && payload.players.length > 0
    ? payload.players
    : (payload.raw && Array.isArray(payload.raw.players) ? payload.raw.players : []);

  snapshot.playerNames = rawPlayers
    .map((player) => {
      if (typeof player === 'string') {
        return { name: player.trim(), score: 0, time: 0 };
      }

      if (!player || typeof player !== 'object') {
        return null;
      }

      const src = player.raw && typeof player.raw === 'object' ? player.raw : player;

      return {
        name: String(player.name || '').trim(),
        score: toInt(src.score) ?? 0,
        time: toInt(src.time) ?? 0,
      };
    })
    .filter((player) => player && player.name !== '');

  // `unknown` stands for a server that never answered. Once it has been checked
  // that is an answer too: nothing is running there.
  const status = checks ? String(checks.status || '').toLowerCase() : '';
  const neverAnswered = status === 'unknown' && Boolean(snapshot.lastProbeAt) && !snapshot.lastOnlineAt;

  snapshot.online = fresh;
  snapshot.offline = !fresh && (status === 'offline' || neverAnswered);
  snapshot.stale = !fresh && !snapshot.offline && Boolean(updatedAt || snapshot.lastOnlineAt);
  snapshot.unavailable = !checks && !updatedAt;
  snapshot.known = Boolean(updatedAt || snapshot.lastProbeAt || snapshot.lastOnlineAt);

  return snapshot;
}

// Whether it is certain that the server is up or down.
function isDefinite(snapshot) {
  return Boolean(snapshot && (snapshot.online || snapshot.offline));
}

/*
  Whether there is no data right now although there was some a moment ago. That
  usually passes within a minute, so nobody has to be told about it.
*/
function isShortGap(snapshot) {
  if (!snapshot || isDefinite(snapshot)) {
    return false;
  }

  const lastAnswer = Math.max(Number(snapshot.updatedAt), Number(snapshot.lastOnlineAt));

  return snapshot.unavailable
    || (snapshot.stale && Date.now() - lastAnswer < config.maxServerAgeSeconds * 1000);
}

/*
  Live state for a set of tracked rows. Accepts either {game, address} objects
  or bare addresses, since some callers only have the address to hand.
*/
async function getSnapshots(items) {
  const entries = [];
  const seen = new Set();

  (items || []).forEach((item) => {
    const address = normalizeAddress(typeof item === 'string' ? item : item.address);
    if (!address || seen.has(address)) {
      return;
    }
    seen.add(address);
    entries.push({ address, game: typeof item === 'string' ? null : item.game });
  });

  const result = new Map();

  if (entries.length === 0) {
    return result;
  }

  // An address with no game cannot be sent to the API, so its game is looked up
  // from the registry the bot already maintains.
  const unknown = entries.filter((entry) => !entry.game).map((entry) => entry.address);

  if (unknown.length > 0) {
    const rows = await db.rows(
      'SELECT game, address FROM gq_servers WHERE address = ANY($1::varchar(255)[])',
      [unknown]
    );
    const gameByAddress = new Map(rows.map((row) => [row.address, row.game]));
    entries.forEach((entry) => {
      if (!entry.game) {
        entry.game = gameByAddress.get(entry.address) || null;
      }
    });
  }

  const resolvable = entries.filter((entry) => entry.game);

  let raw = {};
  try {
    raw = await source.fetchRaw(resolvable);
  } catch (error) {
    // Without an answer every server is "unavailable", never offline.
    console.error(`[servers] could not fetch live data: ${error.message}`);
  }

  entries.forEach((entry) => {
    result.set(entry.address, buildSnapshot(entry.address, raw[entry.address], entry.game));
  });

  await rememberLastSeen(entries, result).catch(() => {});
  await fillNames(result).catch(() => {});

  return result;
}

let shared = null;

function readAllTracked() {
  const reading = {
    at: Date.now(),
    snapshots: store.allActiveTrackedServers().then(getSnapshots),
  };

  // Only a database error ends up here, and the next caller should try again.
  reading.snapshots.catch(() => {
    if (shared === reading) {
      shared = null;
    }
  });

  shared = reading;
  return reading.snapshots;
}

/*
  Live state for the background loops, taken from one reading of every tracked
  server that all of them share for a short time.

  The loops look at the same servers every minute or two. If each of them asked
  on its own, a single Discord would use up the daily requests of a free API key.
  A failed reading is shared as well: asking again at once would only cost more.
*/
async function getTrackedSnapshots(rows) {
  const recent = shared && Date.now() - shared.at < source.shareSeconds() * 1000;
  let snapshots = recent ? await shared.snapshots : null;

  if (!snapshots || rows.some((row) => !snapshots.has(row.address))) {
    // Nothing to share yet, or a server was added since.
    snapshots = await readAllTracked();
  }

  // Two guilds can track one address as different games, so everyone gets the
  // game they asked for.
  return new Map(rows.map((row) => [
    row.address,
    { ...(snapshots.get(row.address) || buildSnapshot(row.address, null)), game: row.game },
  ]));
}

/*
  Keeps a copy of the last known name and map on gq_servers, so a server that is
  down can still be shown by its name rather than as a bare ip:port.
*/
async function rememberLastSeen(entries, snapshots) {
  const rows = entries
    .map((entry) => ({ entry, snapshot: snapshots.get(entry.address) }))
    .filter(({ entry, snapshot }) => entry.game && snapshot && snapshot.online);

  if (rows.length === 0) {
    return;
  }

  await db.query(
    `UPDATE gq_servers g
     SET last_hostname = v.hostname,
         last_map = v.map,
         last_players = v.players,
         last_max_players = v.max_players,
         last_online_at = NOW(),
         last_seen_at = NOW()
     FROM UNNEST($1::varchar[], $2::varchar[], $3::varchar[], $4::varchar[], $5::int[], $6::int[])
       AS v(game, address, hostname, map, players, max_players)
     WHERE g.game = v.game AND g.address = v.address`,
    [
      rows.map(({ entry }) => entry.game),
      rows.map(({ entry }) => entry.address),
      rows.map(({ snapshot }) => (snapshot.name || '').slice(0, 255)),
      rows.map(({ snapshot }) => (snapshot.map || '').slice(0, 160)),
      rows.map(({ snapshot }) => snapshot.players ?? 0),
      rows.map(({ snapshot }) => snapshot.maxPlayers ?? null),
    ]
  );
}

// There is no name in the answer about a server that is down.
async function fillNames(snapshots) {
  const nameless = Array.from(snapshots.values()).filter((snapshot) => !snapshot.name);

  if (nameless.length === 0) {
    return;
  }

  const rows = await db.rows(
    `SELECT DISTINCT ON (address) address, last_hostname
     FROM gq_servers
     WHERE address = ANY($1::varchar(255)[]) AND last_hostname <> ''
     ORDER BY address, last_online_at DESC NULLS LAST`,
    [nameless.map((snapshot) => snapshot.address)]
  );

  rows.forEach((row) => {
    snapshots.get(row.address).name = row.last_hostname;
  });
}

async function getSnapshot(address, game = null) {
  const map = await getSnapshots([{ address, game }]);
  return map.get(normalizeAddress(address)) || null;
}

function describeGame(gameId) {
  return games.gameName(gameId);
}

module.exports = {
  IP_PORT,
  normalizeAddress,
  validateAddress,
  ensureTracked,
  getSnapshots,
  getTrackedSnapshots,
  getSnapshot,
  describeGame,
  buildSnapshot,
  isDefinite,
  isShortGap,
};
