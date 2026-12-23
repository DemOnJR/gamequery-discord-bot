'use strict';

const fs = require('fs');
const path = require('path');

/*
  The bot at gamequery.dev has paid plans. What only that one needs lives in
  src/hosted, which is not part of the public code.

  This is null in every other copy, and then all features are simply on.
*/

const folder = path.join(__dirname, '..', 'hosted');
const wanted = String(process.env.PLAN_MODE || '').trim().toLowerCase() === 'hosted';

if (wanted && !fs.existsSync(folder)) {
  // Going on would switch every paid feature on for everyone.
  throw new Error(
    'PLAN_MODE=hosted only works on the bot at gamequery.dev. '
    + 'Remove it: a copy you run yourself has every feature anyway.'
  );
}

module.exports = wanted ? require(folder) : null;
