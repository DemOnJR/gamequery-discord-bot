'use strict';

const apiSource = require('./apiSource');
const hosted = require('../hosted');

/*
  Where live server data comes from: the gamequery.dev API. The bot is a client of
  that service, not a standalone program, and nothing here queries a game server
  on its own.
*/

function selected() {
  return (hosted && hosted.source) || apiSource;
}

function name() {
  return selected().NAME;
}

function shareSeconds() {
  return selected().SHARE_SECONDS;
}

async function verify() {
  return selected().verify();
}

async function listGames() {
  return selected().listGames();
}

async function fetchRaw(entries) {
  const cleaned = (entries || [])
    .filter((entry) => entry && entry.game && entry.address)
    .map((entry) => ({ game: String(entry.game), address: String(entry.address) }));

  if (cleaned.length === 0) {
    return {};
  }

  return selected().fetchRaw(cleaned);
}

module.exports = { selected, name, shareSeconds, verify, listGames, fetchRaw };
