'use strict';

const { RESTJSONErrorCodes } = require('discord.js');

/*
  What a failed request to Discord says about the thing it was about.

  "Unknown Channel" means that the channel was deleted. A timeout or a server error only
  means that Discord has trouble. What people set up may be forgotten after the first,
  never after the second, and everything that is not listed here counts as trouble.
*/

const GONE = new Set([
  RESTJSONErrorCodes.UnknownChannel,
  RESTJSONErrorCodes.UnknownGuild,
  RESTJSONErrorCodes.UnknownMessage,
]);

// So many clear answers in a row are believed.
const SURE_AFTER = 5;

// From then on, what Discord does not allow is only tried this often.
const REFUSED_RETRY_MINUTES = 15;

function isGone(error) {
  return GONE.has(error.code);
}

/*
  Discord understood the request and said no: the thing is gone, or the bot may not change
  it. A minute later the same request would get the same answer.
*/
function isRefused(error) {
  return error.status >= 400 && error.status < 500;
}

// For lookups: null when the thing is gone. Any other error stays one.
function nullIfGone(error) {
  if (isGone(error)) {
    return null;
  }

  throw error;
}

module.exports = { SURE_AFTER, REFUSED_RETRY_MINUTES, isGone, isRefused, nullIfGone };
