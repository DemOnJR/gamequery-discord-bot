'use strict';

const fs = require('fs');
const config = require('../config');

let catalog = [];
let byId = new Map();

/*
  The API knows these games, but GameQuery gets no readings for them at the
  moment. A server of theirs would never show up as online, so the bot does not
  offer them. Take a game out of here once its servers can be read again.
*/
const WITHOUT_READINGS = new Set([
  'asa',
  'discord',
  'farmingsimulator19',
  'farmingsimulator22',
  'geneshift',
  'mutantfactions',
  'palworld',
  'shootmania',
  'trackmania2',
  'trackmaniaforever',
]);

// A short list that covers most of what Discord communities actually run, used
// to order autocomplete so the common answer is the first one offered.
const POPULAR = [
  'counterstrike16',
  'counterstrike2',
  'csgo',
  'css',
  'rust',
  'minecraft',
  'garrysmod',
  'teamfortress2',
  'ase',
  'asa',
  'dayz',
  'valheim',
  'l4d2',
  'squad',
  'unturned',
  'sdtd',
  'projectzomboid',
  'palworld',
  'conanexiles',
  'insurgencysandstorm',
];

function load() {
  try {
    const raw = fs.readFileSync(config.gamesJsonPath, 'utf8');
    const parsed = JSON.parse(raw);

    if (!Array.isArray(parsed)) {
      throw new Error('games.json is not an array');
    }

    use(parsed);
    console.log(`[games] loaded ${catalog.length} games from ${config.gamesJsonPath}`);
  } catch (error) {
    console.error(`[games] failed to load ${config.gamesJsonPath}:`, error.message);
    catalog = [];
    byId = new Map();
  }

  return catalog;
}

// The names of all games stay known, for servers that were added earlier.
function use(entries) {
  const all = entries
    .filter((entry) => entry && typeof entry.id === 'string')
    .map((entry) => ({ id: String(entry.id), name: String(entry.name || entry.id) }));

  byId = new Map(all.map((entry) => [entry.id.toLowerCase(), entry]));
  catalog = all.filter((entry) => !WITHOUT_READINGS.has(entry.id));
}

function isValidGame(gameId) {
  const game = getGame(gameId);
  return Boolean(game) && !WITHOUT_READINGS.has(game.id);
}

function getGame(gameId) {
  return byId.get(String(gameId || '').toLowerCase()) || null;
}

function gameName(gameId) {
  const game = getGame(gameId);
  return game ? game.name : String(gameId || 'Unknown');
}

function search(term, limit = 25) {
  const needle = String(term || '').trim().toLowerCase();

  if (!needle) {
    const popular = POPULAR.filter(isValidGame).map(getGame);
    const rest = catalog.filter((entry) => !POPULAR.includes(entry.id));
    return popular.concat(rest).slice(0, limit);
  }

  const startsWith = [];
  const contains = [];

  catalog.forEach((entry) => {
    const id = entry.id.toLowerCase();
    const name = entry.name.toLowerCase();

    if (id.startsWith(needle) || name.startsWith(needle)) {
      startsWith.push(entry);
    } else if (id.includes(needle) || name.includes(needle)) {
      contains.push(entry);
    }
  });

  return startsWith.concat(contains).slice(0, limit);
}

function count() {
  return catalog.length;
}

// Every game with its name, also those that are not offered.
function all() {
  return [...byId.values()];
}

/*
  Replaces the bundled catalogue with the live one from the API. The bundled
  copy is a snapshot taken at build time; a self-hosted bot running an old image
  would otherwise reject a game the API had since added.
*/
function replace(entries) {
  if (Array.isArray(entries) && entries.some((entry) => entry && typeof entry.id === 'string')) {
    use(entries);
  }

  return catalog.length;
}

module.exports = { load, isValidGame, getGame, gameName, search, count, all, replace, WITHOUT_READINGS };
