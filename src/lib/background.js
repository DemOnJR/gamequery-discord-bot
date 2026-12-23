'use strict';

/*
  For the background jobs, when Discord takes its time.

  A timer starts them, and it does not wait for the last run. That run is usually over in a
  second, but Discord can be slow, and once the limit for channel renames is used up it
  makes the next one wait for minutes.
*/

const LIMIT_MS = 60 * 60 * 1000;
const PATIENCE_MS = 5 * 1000;

const running = new Map();

// Work that never comes back must not keep its place for good, so it only counts for an hour.
function isRunning(key) {
  const work = running.get(key);
  return Boolean(work) && Date.now() - work.startedAt < LIMIT_MS;
}

// The keys of everything that is still being done.
const inProgress = () => new Set(Array.from(running.keys()).filter(isRunning));

/*
  Does something unless it is still being done. The next run would otherwise send the same
  alert again, or queue another rename behind the one that is waiting.
*/
async function alone(key, work) {
  if (isRunning(key)) {
    return undefined;
  }

  const mine = { startedAt: Date.now() };
  running.set(key, mine);

  try {
    return await work();
  } finally {
    if (running.get(key) === mine) {
      running.delete(key);
    }
  }
}

/*
  Waits for something, but not for long. After a few seconds it goes on by itself, so that
  one slow channel does not hold up all the others.
*/
async function briefly(work) {
  let timer;
  const enough = new Promise((resolve) => {
    timer = setTimeout(resolve, PATIENCE_MS);
  });

  try {
    await Promise.race([work, enough]);
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { alone, briefly, inProgress };
