'use strict';

const crypto = require('crypto');

/*
  Options for a message that may be posted only once.

  When Discord takes a message but answers too late, the library sends it again, and so does
  the next run of a job. Discord ignores such a copy if it has the same nonce as a message
  of the last few minutes. So the key has to stay the same whenever the same message is sent
  again, and has to be another one for every new message.
*/
function once(...key) {
  const nonce = crypto.createHash('sha1').update(JSON.stringify(key)).digest('hex').slice(0, 24);
  return { nonce, enforceNonce: true };
}

module.exports = { once };
