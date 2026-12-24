'use strict';

/*
  Everything that can be verified without a Discord token or a database:
  the command payloads Discord will accept, the name-template renderer, the
  alert transition rules, and that the chart renderer produces a real PNG with
  text in it. Run with `npm run check`.

  This is the test that would have caught the two mistakes most likely to ship
  unnoticed: a slash command that Discord rejects at registration (which only
  shows up at boot), and a chart rendered without a font, which silently
  produces a graph with no labels rather than an error.
*/

const assert = require('assert');
const net = require('net');
const path = require('path');

process.env.GAMES_JSON_PATH = process.env.GAMES_JSON_PATH
  || path.join(__dirname, '..', 'data', 'games.json');
process.env.FONT_DIR = process.env.FONT_DIR || '/usr/share/fonts/dejavu';
// This is about the bot as anyone can run it.
delete process.env.PLAN_MODE;

const checks = [];

function check(name, fn) {
  checks.push({ name, fn });
}

// --- Slash command payloads -------------------------------------------------

const commands = require('../src/commands');

check('every command produces a payload Discord accepts', () => {
  const payload = commands.toJSON();
  assert.ok(payload.length >= 10, `expected at least 10 commands, got ${payload.length}`);

  const names = new Set();

  payload.forEach((command) => {
    assert.ok(/^[-_\p{L}\p{N}]{1,32}$/u.test(command.name), `bad command name: ${command.name}`);
    assert.ok(command.description && command.description.length <= 100, `bad description on /${command.name}`);
    assert.ok(!names.has(command.name), `duplicate command name ${command.name}`);
    names.add(command.name);

    (command.options || []).forEach((option) => {
      assert.ok(option.description.length <= 100, `option description too long on /${command.name}`);

      (option.options || []).forEach((subOption) => {
        assert.ok(
          subOption.description.length <= 100,
          `sub-option description too long on /${command.name} ${option.name} ${subOption.name}`
        );
      });
    });
  });
});

check('every command exposes an execute function', () => {
  commands.names().forEach((name) => {
    const command = commands.get(name);
    assert.strictEqual(typeof command.execute, 'function', `/${name} has no execute`);
  });
});

check('every autocomplete option has an autocomplete handler', () => {
  commands.toJSON().forEach((command) => {
    const handler = commands.get(command.name);

    const usesAutocomplete = (command.options || []).some((option) => option.autocomplete
      || (option.options || []).some((subOption) => subOption.autocomplete));

    if (usesAutocomplete) {
      assert.strictEqual(
        typeof handler.autocomplete,
        'function',
        `/${command.name} declares autocomplete but has no handler`
      );
    }
  });
});

// --- Name templates ---------------------------------------------------------

const templates = require('../src/lib/templates');

check('a reachable server renders its live count', () => {
  const snapshot = { online: true, players: 24, maxPlayers: 32, map: 'de_dust2', name: 'Test', known: true };
  const rendered = templates.renderServerTemplate('{dot} {players}/{maxplayers} online', snapshot, { address: '1.2.3.4:27015' });
  assert.strictEqual(rendered, '🟢 24/32 online');
});

check('an unreachable server never renders as zero players', () => {
  const snapshot = { online: false, stale: false, players: 0, maxPlayers: 32, known: true };
  const rendered = templates.renderServerTemplate('{players}/{maxplayers}', snapshot, { address: '1.2.3.4:27015' });
  assert.ok(rendered.startsWith('--'), `expected "--", got "${rendered}"`);
});

check('a total counter ignores offline servers', () => {
  const tracked = [{ address: 'a', game: 'x' }, { address: 'b', game: 'x' }];
  const snapshots = new Map([
    ['a', { online: true, players: 10, maxPlayers: 32 }],
    ['b', { online: false, players: 99, maxPlayers: 32 }],
  ]);

  const rendered = templates.renderTotalTemplate('{players} on {servers_online}/{servers_total}', snapshots, tracked);
  assert.strictEqual(rendered, '10 on 1/2');
});

check('a template is capped at the Discord channel name limit', () => {
  const snapshot = { online: true, players: 1, maxPlayers: 2, name: 'x'.repeat(200), known: true };
  const rendered = templates.renderServerTemplate('{name} {players}', snapshot, { address: 'a' });
  assert.ok(rendered.length <= 100, `rendered ${rendered.length} characters`);
});

check('template validation rejects unknown placeholders', () => {
  assert.strictEqual(templates.validateTemplate('{playerz}').ok, false);
  assert.strictEqual(templates.validateTemplate('no placeholders').ok, false);
  assert.strictEqual(templates.validateTemplate('{players} online').ok, true);
});

// --- Alert transitions ------------------------------------------------------

const alerts = require('../src/workers/alerts');

check('an offline alert fires on the transition, not on every pass', () => {
  const alert = { alert_type: 'offline' };
  assert.strictEqual(alerts.shouldFire(alert, 'up', 'down'), true, 'should fire when it drops');
  assert.strictEqual(alerts.shouldFire(alert, 'down', 'down'), false, 'should not repeat while down');
  assert.strictEqual(alerts.shouldFire(alert, null, 'down'), false, 'should not fire on first sight');
  assert.strictEqual(alerts.shouldFire(alert, 'unknown', 'down'), false, 'should not fire out of unknown');
});

check('an online alert fires only on recovery', () => {
  const alert = { alert_type: 'online' };
  assert.strictEqual(alerts.shouldFire(alert, 'down', 'up'), true);
  assert.strictEqual(alerts.shouldFire(alert, 'up', 'down'), false);
});

check('a threshold alert reads the player count', () => {
  const alert = { alert_type: 'players_above', threshold: 20 };
  assert.strictEqual(alerts.currentState(alert, { online: true, players: 25 }), 'above');
  assert.strictEqual(alerts.currentState(alert, { online: true, players: 5 }), 'below');
  assert.strictEqual(alerts.currentState(alert, { online: false, players: 25 }), 'unknown');
  assert.strictEqual(alerts.shouldFire(alert, 'below', 'above'), true);
  assert.strictEqual(alerts.shouldFire(alert, 'above', 'above'), false);
});

check('a full alert needs a slot count to mean anything', () => {
  const alert = { alert_type: 'full' };
  assert.strictEqual(alerts.currentState(alert, { online: true, players: 32, maxPlayers: 32 }), 'full');
  assert.strictEqual(alerts.currentState(alert, { online: true, players: 32, maxPlayers: null }), 'unknown');
});

// --- Address validation -----------------------------------------------------

const servers = require('../src/lib/servers');

check('address validation accepts ip:port and rejects the rest', () => {
  assert.strictEqual(servers.validateAddress('203.0.113.10:27015').ok, true);
  assert.strictEqual(servers.validateAddress('play.example.com:27015').ok, false, 'hostnames must be rejected');
  assert.strictEqual(servers.validateAddress('203.0.113.10').ok, false, 'a missing port must be rejected');
  assert.strictEqual(servers.validateAddress('203.0.113.999:27015').ok, false, 'a bad octet must be rejected');
  assert.strictEqual(servers.validateAddress('203.0.113.10:99999').ok, false, 'a bad port must be rejected');
  // Some programs read this one as 10.0.0.1.
  assert.strictEqual(servers.validateAddress('012.0.0.1:27015').ok, false, 'an extra 0 must be rejected');
});

check('only addresses that can be reached from the internet are accepted', () => {
  const unreachable = new net.BlockList();
  [
    ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
    ['192.168.0.0', 16], ['224.0.0.0', 3],
  ].forEach(([network, bits]) => unreachable.addSubnet(network, bits));

  for (let start = 0; start < 256 * 256; start += 1) {
    [`${start >> 8}.${start & 255}.0.0`, `${start >> 8}.${start & 255}.255.255`].forEach((ip) => {
      assert.strictEqual(servers.validateAddress(`${ip}:27015`).ok, !unreachable.check(ip), ip);
    });
  }

  assert.match(servers.validateAddress('192.168.0.1:27015').reason, /private address/);
});

// --- Chart rendering --------------------------------------------------------

const chart = require('../src/lib/chart');

check('the player chart renders a real PNG', () => {
  const now = Date.now();
  const points = Array.from({ length: 96 }, (_, index) => ({
    at: new Date(now - (96 - index) * 15 * 60 * 1000),
    players: index % 17 === 0 ? null : Math.round(12 + 10 * Math.sin(index / 6)),
  }));

  const png = chart.renderPlayerChart(
    [{ label: 'Test server', points }],
    {
      title: 'Test server',
      subtitle: 'Counter-Strike 1.6 · 203.0.113.10:27015',
      rangeKey: '24h',
      rangeLabel: 'Last 24 hours',
      capacity: 32,
      footer: 'Average 12.0 · peak 22',
    }
  );

  assert.ok(Buffer.isBuffer(png), 'not a buffer');
  assert.strictEqual(png.slice(1, 4).toString('ascii'), 'PNG', 'not a PNG');

  /*
    A chart rendered without a registered font still produces a valid PNG,
    just with no labels on it. Size is the cheap proxy that catches it: the
    blank version comes out around 3 KB, a labelled one is far larger.
  */
  assert.ok(png.length > 8000, `PNG is only ${png.length} bytes, which means the fonts did not load`);
});

check('an empty series renders the explanatory chart rather than throwing', () => {
  const png = chart.renderPlayerChart([{ label: 'Nothing', points: [] }], { rangeKey: '24h' });
  assert.ok(Buffer.isBuffer(png) && png.length > 0);
});

check('a comparison chart renders every series', () => {
  const now = Date.now();
  const series = ['A', 'B', 'C'].map((label, seriesIndex) => ({
    label,
    points: Array.from({ length: 40 }, (_, index) => ({
      at: new Date(now - (40 - index) * 30 * 60 * 1000),
      players: 5 + seriesIndex * 7 + (index % 5),
    })),
  }));

  const png = chart.renderPlayerChart(series, { rangeKey: '7d', title: '3 servers compared' });
  assert.ok(png.length > 8000, `comparison PNG is only ${png.length} bytes`);
});

check('the peak-hour chart renders', () => {
  const profile = Array.from({ length: 24 }, (_, hour) => ({
    hour,
    avgPlayers: Math.round(5 + 15 * Math.sin((hour / 24) * Math.PI)),
    peakPlayers: 30,
  }));

  const png = chart.renderHourProfile(profile, { title: 'Peak hours', rangeLabel: '14 days' });
  assert.ok(png.length > 8000, `peak PNG is only ${png.length} bytes`);
});

// --- Hostile server data ----------------------------------------------------

/*
  Everything a game server reports is attacker-controlled: anyone can point
  /server at a box they run. Discord rejects the WHOLE message if one embed
  field exceeds 1024 characters, so an uncapped field is a denial of service on
  the command, not a cosmetic issue.
*/

const embedsLib = require('../src/lib/embeds');

check('a hostile hostname cannot break out of an embed field', () => {
  const nasty = '`'.repeat(50) + '@everyone **' + 'A'.repeat(5000);
  const value = embedsLib.safeValue(nasty, 200);
  assert.ok(value.length <= 1024, `safeValue returned ${value.length} characters`);
  assert.ok(!value.includes('**'), 'markdown was not escaped');
});

check('a hostile connect string stays inside its code span', () => {
  const value = embedsLib.safeCode('1.2.3.4:27015` @everyone `' + 'B'.repeat(5000), 100);
  assert.ok(value.length <= 100, `safeCode returned ${value.length} characters`);
  assert.ok(!value.includes('`'), 'a backtick survived, which would close the code span');
});

check('every embed field stays inside the Discord limits for a hostile server', () => {
  const hostile = {
    address: '203.0.113.10:27015',
    game: 'counterstrike16',
    name: 'X'.repeat(4000),
    map: 'm'.repeat(4000),
    connect: 'c'.repeat(4000),
    players: 5,
    maxPlayers: 32,
    ping: 20,
    bots: 0,
    online: false,
    stale: true,
    known: true,
    playerNames: [],
    updatedAt: new Date(),
    lastProbeAt: new Date(),
    lastOnlineAt: new Date(),
  };

  const built = embedsLib.serverEmbed(hostile).data;

  assert.ok(built.title.length <= 256, `title is ${built.title.length}`);
  (built.fields || []).forEach((field) => {
    assert.ok(field.name.length <= 256, `field name ${field.name.length}`);
    assert.ok(field.value.length <= 1024, `field "${field.name}" is ${field.value.length} characters`);
  });
  assert.ok((built.description || '').length <= 4096, 'description too long');

  const total = JSON.stringify(built).length;
  assert.ok(total < 6000, `embed total ${total} exceeds the 6000 character budget`);
});

check('a hostile server cannot blow the list embed', () => {
  const rows = Array.from({ length: 25 }, (_, i) => ({ id: i, address: `10.0.0.${i}:27015`, game: 'counterstrike16', label: null }));
  const snapshots = new Map(rows.map((row) => [row.address, {
    online: true, players: 5, maxPlayers: 32, known: true,
    name: 'N'.repeat(2000), map: 'M'.repeat(2000),
  }]));

  const built = embedsLib.serverListEmbed(rows, snapshots, { title: 'x' }).data;
  assert.ok(built.description.length <= 4096, `description is ${built.description.length}`);
});

check('a long map name cannot overflow the alert state column', () => {
  /*
    discord_alerts.last_state is VARCHAR(32) and Postgres ERRORS rather than
    truncating, so storing the raw map name threw on every tick forever for any
    map called something like cs_assault_winter_extended_v3_final.
  */
  const alert = { alert_type: 'map_change' };
  const long = 'cs_assault_winter_extended_v3_final_'.repeat(10);
  const state = alerts.currentState(alert, { online: true, map: long });

  assert.ok(state.length <= 32, `state is ${state.length} characters, column allows 32`);
  assert.notStrictEqual(state, alerts.currentState(alert, { online: true, map: `${long}x` }), 'different maps must give different states');
  assert.strictEqual(state, alerts.currentState(alert, { online: true, map: long }), 'the same map must be stable');
  assert.strictEqual(alerts.shouldFire(alert, state, alerts.currentState(alert, { online: true, map: 'de_dust2' })), true);
});

check('charts survive absurd player counts without throwing', () => {
  const now = Date.now();
  [0, 1, 999999, 2 ** 31 - 1].forEach((value) => {
    const points = [
      { at: new Date(now - 3600000), players: 0 },
      { at: new Date(now), players: value },
    ];
    const png = chart.renderPlayerChart([{ label: 'x', points }], { rangeKey: '24h', capacity: value });
    assert.ok(Buffer.isBuffer(png) && png.length > 0, `failed at ${value}`);
  });
});

check('a single reading and identical timestamps do not divide by zero', () => {
  const at = new Date();
  const one = chart.renderPlayerChart([{ label: 'x', points: [{ at, players: 3 }] }], { rangeKey: '24h' });
  assert.ok(one.length > 0);

  const flat = chart.renderPlayerChart(
    [{ label: 'x', points: [{ at, players: 3 }, { at, players: 4 }] }],
    { rangeKey: '24h' }
  );
  assert.ok(flat.length > 0);
});

// --- Uptime and reports -----------------------------------------------------

const uptimeCmd = require('../src/commands/uptime');
const reportsLib = require('../src/lib/reports');

check('outages are grouped into incidents, not counted per bucket', () => {
  const at = (i) => new Date(Date.now() - (100 - i) * 300000);
  const points = Array.from({ length: 100 }, (_, i) => ({ at: at(i), uptime: 100 }));

  // One outage six buckets long, and a separate one of two.
  for (let i = 20; i < 26; i += 1) points[i].uptime = 0;
  for (let i = 60; i < 62; i += 1) points[i].uptime = 10;

  const incidents = uptimeCmd.findIncidents(points);
  assert.strictEqual(incidents.length, 2, `expected 2 incidents, got ${incidents.length}`);
  assert.strictEqual(incidents[0].buckets, 6);
  assert.strictEqual(incidents[1].buckets, 2);
});

check('a bucket with no samples is not counted as an outage', () => {
  const at = (i) => new Date(Date.now() - (10 - i) * 300000);
  const points = Array.from({ length: 10 }, (_, i) => ({ at: at(i), uptime: 100 }));
  points[4].uptime = null;
  points[5].uptime = undefined;

  assert.strictEqual(uptimeCmd.findIncidents(points).length, 0, 'missing data must not read as downtime');
});

check('a degraded bucket is not an outage', () => {
  const at = (i) => new Date(Date.now() - (5 - i) * 300000);
  const points = Array.from({ length: 5 }, (_, i) => ({ at: at(i), uptime: 80 }));
  assert.strictEqual(uptimeCmd.findIncidents(points).length, 0, '80% answered is degraded, not down');
});

check('a missing previous window is reported honestly, not as +100%', () => {
  assert.strictEqual(reportsLib.trendText(null), 'no prior window');
  assert.strictEqual(reportsLib.trendText(0.4), 'flat');
  assert.ok(reportsLib.trendText(12).startsWith('+12%'));
  assert.ok(reportsLib.trendText(-30).startsWith('-30%'));
});

check('the uptime chart renders and distinguishes up, down and no data', () => {
  const now = Date.now();
  const points = Array.from({ length: 60 }, (_, i) => ({
    at: new Date(now - (60 - i) * 300000),
    uptime: i > 20 && i < 26 ? 0 : (i > 40 && i < 44 ? null : 100),
  }));

  const png = chart.renderUptimeChart(points, { title: 'x', rangeKey: '24h', rangeLabel: 'Last 24 hours' });
  assert.ok(png.length > 8000, `uptime PNG is only ${png.length} bytes`);

  const empty = chart.renderUptimeChart([], { rangeKey: '24h' });
  assert.ok(Buffer.isBuffer(empty) && empty.length > 0, 'an empty uptime range must still render');
});

// --- Dashboard components ---------------------------------------------------

const dashboardCmd = require('../src/commands/dashboard');

check('every dashboard control id is namespaced so the router can claim it', () => {
  Object.values(dashboardCmd.ID).forEach((id) => {
    assert.ok(id.startsWith('gqd:'), `${id} is not namespaced`);
    assert.ok(id.length <= 100, `${id} exceeds the Discord custom id limit`);
  });
});

check('the component router ignores ids that are not ours', async () => {
  const handled = await dashboardCmd.handleComponent({ customId: 'someone-elses-button' });
  assert.strictEqual(handled, false, 'the router claimed a foreign component');
});

// --- Cross-guild isolation --------------------------------------------------

const storeSource = require('fs').readFileSync(require('path').join(__dirname, '..', 'src', 'lib', 'store.js'), 'utf8');

check('every command-facing read and write is scoped to one guild', () => {
  /*
    A guild admin must never be able to reach another guild's rows. The workers
    legitimately act on a row id they already fetched under a guild scope, so
    they are listed here by name rather than matched loosely.
  */
  const workerOnly = new Set([
    'touchCounter', 'failCounter', 'dropCounter',
    'touchStatusMessage', 'failStatusMessage', 'dropStatusMessage',
    'setAlertState', 'deactivateAlert',
    'markReportSent', 'dueReports',
    'allActiveTrackedServers', 'guildsWithWork',
  ]);

  const functions = storeSource.split(/\nasync function /).slice(1);

  functions.forEach((body) => {
    const name = body.slice(0, body.indexOf('('));

    if (workerOnly.has(name)) {
      return;
    }

    /*
      A function is scoped if it filters on guild_id, or if it INSERTs guild_id
      as its first bound parameter (an insert has nothing to filter, but the
      guild still has to come from the caller rather than from user input).
    */
    const filters = /guild_id = \$1|guild_id = EXCLUDED\.guild_id|[cmat]\.guild_id = \$1|ON CONFLICT \(guild_id,/.test(body);
    const insertsScoped = /INSERT INTO \w+\s*\(\s*guild_id\s*,/.test(body)
      && /String\(guildId\)/.test(body);

    assert.ok(filters || insertsScoped, `store.${name} has no guild_id scope`);
  });
});

check('the alert insert proves the server belongs to the guild', () => {
  const insert = storeSource.slice(storeSource.indexOf('async function addAlert'));
  assert.ok(
    /FROM discord_tracked_servers t\s+WHERE t\.id = \$2 AND t\.guild_id = \$1/.test(insert),
    'addAlert can attach an alert to another guild\'s tracked server'
  );
});

check('upserts cannot rewrite another guild row', () => {
  ['addCounter', 'addStatusMessage'].forEach((name) => {
    const body = storeSource.slice(storeSource.indexOf(`async function ${name}`));
    const upsert = body.slice(0, body.indexOf('RETURNING'));
    assert.ok(upsert.includes('guild_id = EXCLUDED.guild_id'), `${name} has an unguarded ON CONFLICT`);
  });
});

function eachSql(look) {
  /*
    Takes template literals that actually look like SQL, rather than any string
    containing a SQL word: an error message reading "I could not delete the
    channel: ${err}" is English, not a query, and matching it would train
    everyone to ignore these checks.
  */
  const fs = require('fs');
  const dir = require('path').join(__dirname, '..', 'src');
  const files = [];

  (function walk(d) {
    fs.readdirSync(d, { withFileTypes: true }).forEach((entry) => {
      const full = require('path').join(d, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.js')) files.push(full);
    });
  })(dir);

  const SQL_START = /^\s*(SELECT|INSERT\s+INTO|UPDATE|DELETE\s+FROM|WITH)\b/i;

  files.forEach((file) => {
    const text = fs.readFileSync(file, 'utf8');
    const literals = text.match(/`(?:[^`\\]|\\.)*`/g) || [];

    literals.forEach((literal) => {
      const body = literal.slice(1, -1);

      if (SQL_START.test(body)) {
        look(file, body);
      }
    });
  });
}

check('no SQL is built by string interpolation', () => {
  eachSql((file, body) => {
    assert.ok(
      !body.includes('${'),
      `${file} interpolates a value into SQL instead of using a parameter:\n${body.slice(0, 120)}`
    );
  });
});

check('no parameter is both inserted and compared', () => {
  /*
    Postgres gives a parameter one type: that of the column where it is a new value, text
    where it is compared. It refuses a statement that needs both, but nothing in here ever
    asks a real database, so this looks for the pattern.
  */
  let seen = 0;

  eachSql((file, body) => {
    const [, values = ''] = /\bINSERT\s+INTO\b[^)]*\)\s*SELECT\b([\s\S]*?)\bFROM\b/i.exec(body) || [];

    values.split(',').map((value) => value.trim()).filter((value) => /^\$\d+$/.test(value)).forEach((parameter) => {
      seen += 1;
      const uses = body.match(/\$\d+/g).filter((found) => found === parameter);
      assert.strictEqual(uses.length, 1, `${file} inserts ${parameter} and uses it again:\n${body.slice(0, 120)}`);
    });
  });

  assert.ok(seen > 0, 'found no INSERT ... SELECT to look at');
});

// --- Missing data -----------------------------------------------------------

/*
  The bot must never mistake missing data for a server that is down. These checks
  run the real background loops with a made-up API, database and Discord.
*/

const db = require('../src/lib/db');
const store = require('../src/lib/store');
const source = require('../src/lib/source');
const history = require('../src/lib/history');
const reports = require('../src/lib/reports');
const entitlement = require('../src/lib/entitlement');
const shared = require('../src/commands/shared');
const sampler = require('../src/workers/sampler');
const refresher = require('../src/workers/refresher');
const reportWorker = require('../src/workers/reports');

const ADDRESS = '203.0.113.10:27015';
const SERVER = { server_id: 7, address: ADDRESS, game: 'counterstrike16', label: 'Test server' };

const realNow = Date.now;
let minutesPassed = 0;

function wait(minutes) {
  minutesPassed += minutes;
  Date.now = () => realNow() + minutesPassed * 60 * 1000;
}

const ago = (minutes) => new Date(Date.now() - minutes * 60 * 1000).toISOString();

// What the API sends about a server.
const API = {
  up: () => ({
    name: 'Test server',
    map: 'de_dust2',
    numplayers: 12,
    maxplayers: 32,
    updated: ago(1).slice(0, 19).replace('T', ' '),
    _updater: { status: 'online', last_probe_at: ago(1), last_online_at: ago(1) },
  }),
  down: () => ({ message: 'No data', _updater: { status: 'offline', last_probe_at: ago(1), last_online_at: ago(20) } }),
  neverAnswered: () => ({ message: 'No data', _updater: { status: 'unknown', last_probe_at: ago(1), last_online_at: null } }),
  notChecked: () => ({ message: 'No data', _updater: { status: 'unknown', last_probe_at: null, last_online_at: null } }),
  // The last reading has expired, but nobody found the server down.
  late: () => ({ message: 'No data', _updater: { status: 'online', last_probe_at: ago(6), last_online_at: ago(6) } }),
  noState: () => ({ message: 'No data' }),
};

const about = (answer) => () => ({ [ADDRESS]: answer() });

const GAPS = {
  'the API cannot be reached': () => { throw new Error('made-up outage'); },
  'the API says nothing about the server': () => ({}),
  'the API does not know its state': about(API.noState),
  'the checks are late': about(API.late),
};

// One Discord that tracks one server, with an offline alert and a counter.
function createWorld(answer) {
  // Nothing may be left from the reading of an earlier check.
  wait(60);

  const world = {
    answer,
    requests: 0,
    // Discord does what it is asked, unless this throws.
    discord: () => {},
    asked: 0,
    left: false,
    pings: [],
    renames: [],
    edits: 0,
    samples: [],
    alert: { ...SERVER, id: 1, guild_id: 'g', channel_id: 'c', alert_type: 'offline', last_state: 'up', is_active: true },
    moreAlerts: [],
    counter: {
      id: 1,
      channel_id: 'c',
      tracked_server_id: 1,
      name_template: '{dot} {players}/{maxplayers}',
      last_rendered_name: '🟢 12/32',
      last_updated_at: ago(3),
      fail_streak: 0,
    },
    message: null,
    report: null,
  };

  const ask = (work) => async (given) => {
    world.asked += 1;
    world.discord();
    return work(given);
  };

  const channel = {
    manageable: true,
    permissionsFor: () => ({ has: () => true }),
    send: ask((message) => {
      world.pings.push(message.embeds[0].data.title);
      return { id: 'm' };
    }),
    setName: ask((name) => world.renames.push(name)),
    messages: { fetch: ask(() => ({ edit: ask(() => { world.edits += 1; }) })) },
  };
  const guild = {
    id: 'g',
    name: 'Test',
    members: { me: { id: 'bot', permissions: { has: () => true } } },
    roles: { everyone: { id: 'everyone' } },
    channels: { cache: new Map([['c', channel]]), fetch: ask(() => channel) },
  };
  const guilds = { cache: new Map([['g', guild]]), fetch: ask(() => guild) };
  Object.assign(world, { channel, guild, client: { guilds } });

  source.fetchRaw = async () => {
    world.requests += 1;
    return world.answer();
  };

  // Reading a row gives a copy, which is out of date as soon as somebody changes the row.
  const listed = (rows) => rows.filter(Boolean).map((row) => ({ ...row }));
  const allAlerts = () => [world.alert, ...world.moreAlerts];
  const alertOf = (id) => allAlerts().find((alert) => alert.id === id);

  db.rows = async (sql) => {
    if (!sql.includes('FROM discord_alerts')) {
      return [];
    }

    return listed(allAlerts().filter((alert) => alert.is_active || !sql.includes('is_active = TRUE')));
  };
  // One of everything, and no history yet.
  db.one = async () => ({ total: 1, current_avg: 0, previous_avg: 0, peak: 0, samples: 0, online_samples: 0 });
  db.query = async () => ({ rowCount: 0 });
  history.recordSamples = async (entries) => world.samples.push(...entries);
  entitlement.markGuildLeft = async () => { world.left = true; };

  const touch = (row, more) => Object.assign(row, { last_updated_at: ago(0), fail_streak: 0 }, more);
  const refuse = (row) => Object.assign(row, { fail_streak: row.fail_streak + 1, updated_at: ago(0) }).fail_streak;

  Object.assign(store, {
    allActiveTrackedServers: async () => [SERVER],
    listTracked: async () => [{ ...SERVER, id: 1 }],
    getTracked: async () => ({ ...SERVER, id: 1 }),
    guildsWithWork: async () => [{ guild_id: 'g' }],
    listCounters: async () => listed([world.counter]),
    touchCounter: async (id, name) => { touch(world.counter, { last_rendered_name: name }); },
    failCounter: async () => refuse(world.counter),
    dropCounter: async () => { world.counter = null; },
    listStatusMessages: async () => listed([world.message]),
    touchStatusMessage: async () => { touch(world.message); },
    failStatusMessage: async () => refuse(world.message),
    dropStatusMessage: async () => { world.message = null; },
    setAlertState: async (id, state, fired) => {
      Object.assign(alertOf(id), { last_state: state }, fired && { last_fired_at: ago(0) });
    },
    deactivateAlert: async (id) => { alertOf(id).is_active = false; },
    dueReports: async () => listed([world.report]),
    markReportSent: async () => { world.report = null; },
  });

  return world;
}

// Runs a job again and again. What it writes about trouble is left out, there is a lot of it.
async function repeat(job, world, times, minutes) {
  const { error } = console;
  console.error = () => {};

  try {
    for (let i = 0; i < times; i += 1) {
      await job.tick(world.client);
      wait(minutes);
    }
  } finally {
    console.error = error;
  }
}

// The alerts run every two minutes and the refresher every minute.
const runAlerts = (world, passes) => repeat(alerts, world, passes, 2);
const runRefresher = (world, minutes) => repeat(refresher, world, minutes, 1);

let commandsRun = 0;

async function runCommand(world, name, sub) {
  let answer;
  const keep = async (message) => { answer = message; };

  commandsRun += 1;
  await commands.get(name).execute({
    id: String(commandsRun),
    guild: world.guild,
    guildId: world.guild.id,
    user: { tag: 'someone' },
    options: {
      getSubcommand: () => sub,
      getString: () => null,
      getInteger: () => null,
      getChannel: () => world.channel,
      getRole: () => world.role,
    },
    inGuild: () => true,
    memberPermissions: { has: () => true },
    deferReply: async () => {},
    reply: keep,
    editReply: keep,
  });

  return answer;
}

check('only a server that was checked and does not answer is offline', () => {
  const verdict = (payload) => {
    const snapshot = servers.buildSnapshot(ADDRESS, payload, SERVER.game);
    return ['online', 'offline', 'stale', 'unavailable'].filter((state) => snapshot[state]).join();
  };

  assert.strictEqual(verdict(API.up()), 'online');
  assert.strictEqual(verdict(API.down()), 'offline');
  assert.strictEqual(verdict(API.neverAnswered()), 'offline');
  assert.strictEqual(verdict(API.notChecked()), '');
  assert.strictEqual(verdict(API.late()), 'stale');
  assert.strictEqual(verdict(API.noState()), 'unavailable');
  assert.strictEqual(verdict({ ...API.up(), updated: ago(20), _updater: undefined }), 'stale');
  assert.strictEqual(verdict({ ...API.up(), _updater: API.down()._updater }), 'online', 'a fresh reading counts more');
});

Object.entries(GAPS).forEach(([gap, answer]) => {
  check(`nobody is pinged when ${gap}`, async () => {
    const world = createWorld(answer);

    await runAlerts(world, 15);
    assert.deepStrictEqual(world.pings, []);
    assert.strictEqual(world.alert.last_state, 'up', 'the alert forgot what it saw last');

    // Down for real once the data is back.
    world.answer = about(API.down);
    await runAlerts(world, 3);
    assert.deepStrictEqual(world.pings, ['🔴 Test server went offline']);
  });

  check(`no downtime is recorded when ${gap}`, async () => {
    const world = createWorld(answer);
    await sampler.tick();
    assert.deepStrictEqual(world.samples, []);
  });

  check(`a counter keeps its number for a while when ${gap}`, async () => {
    const world = createWorld(answer);

    await refresher.tick(world.client);
    assert.deepStrictEqual(world.renames, []);

    wait(10);
    await refresher.tick(world.client);
    assert.strictEqual(world.renames.length, 1, 'the counter never says that there is no data');
    assert.match(world.renames[0], /^(🟡|⚫) --\/\?$/u);
  });
});

check('a server that is really up or down is recorded and shown as that', async () => {
  const up = createWorld(about(API.up));
  await sampler.tick();
  assert.deepStrictEqual(up.samples, [{ serverId: 7, players: 12, maxPlayers: 32, online: true }]);

  const down = createWorld(about(API.down));
  await sampler.tick();
  await refresher.tick(down.client);
  assert.deepStrictEqual(down.samples, [{ serverId: 7, players: 0, maxPlayers: null, online: false }]);
  assert.deepStrictEqual(down.renames, ['🔴 --/?']);
});

check('a server with no record of earlier answers is not reported as down', async () => {
  const world = createWorld(about(API.neverAnswered));
  await alerts.tick(world.client);
  assert.deepStrictEqual(world.pings, []);
  assert.strictEqual(world.alert.last_state, 'up');
});

check('a ping that is due during the cooldown is sent once it is over', async () => {
  const world = createWorld(about(API.down));
  Object.assign(world.alert, { cooldown_minutes: 15, last_fired_at: ago(5) });

  await runAlerts(world, 5);
  assert.deepStrictEqual(world.pings, []);

  await runAlerts(world, 5);
  assert.deepStrictEqual(world.pings, ['🔴 Test server went offline']);
});

check('a ping that is no longer true after the cooldown is dropped', async () => {
  const world = createWorld(about(API.down));
  Object.assign(world.alert, { cooldown_minutes: 15, last_fired_at: ago(5) });

  await runAlerts(world, 2);
  world.answer = about(API.up);
  await runAlerts(world, 10);
  assert.deepStrictEqual(world.pings, []);
});

check('a ping that Discord did not take is sent on the next pass', async () => {
  const world = createWorld(about(API.down));
  const { send } = world.channel;

  world.channel.send = async () => { throw new Error('made-up outage'); };
  await runAlerts(world, 1);
  world.channel.send = send;
  await runAlerts(world, 3);
  assert.deepStrictEqual(world.pings, ['🔴 Test server went offline']);
});

check('a report without any history does not say zero players', async () => {
  const world = createWorld(about(API.up));
  const { embed } = await reports.build(world.guild);
  const field = (name) => embed.data.fields.find((entry) => entry.name === name).value;

  assert.strictEqual(field('Average players'), '--');
  assert.strictEqual(field('Peak'), '--');
  assert.strictEqual(field('Right now'), '12 players across 1/1 servers');
});

check('a total counter does not turn missing data into zero players', () => {
  const tracked = [{ address: 'a' }, { address: 'b' }];
  const name = (a, b) => templates.renderTotalTemplate(
    '{dot} {players} on {servers_online}/{servers_total}',
    new Map([['a', a], ['b', b]]),
    tracked
  );

  assert.strictEqual(name({ offline: true }, { offline: true }), '🔴 0 on 0/2');
  assert.strictEqual(name({ offline: true }, { stale: true }), '⚫ -- on --/2');
  assert.strictEqual(name({ online: true, players: 4 }, { unavailable: true }), '🟢 4 on 1/2');
});

check('the background loops share one request', async () => {
  const world = createWorld(about(API.up));
  const runAll = () => Promise.all([
    sampler.tick(),
    refresher.tick(world.client),
    alerts.tick(world.client),
    reports.build(world.guild),
  ]);

  await runAll();
  wait(1);
  await runAll();
  assert.strictEqual(world.requests, 1);

  wait(1);
  await runAll();
  assert.strictEqual(world.requests, 2);
});

check('nothing is requested while no counter is due', async () => {
  const world = createWorld(about(API.up));
  world.counter.last_updated_at = ago(1);
  await refresher.tick(world.client);
  assert.strictEqual(world.requests, 0);
});

// --- Trouble at Discord -----------------------------------------------------

/*
  The bot may only forget what was really deleted. These checks give the same loops every
  kind of answer that Discord has.
*/

const { DiscordAPIError, HTTPError, PermissionFlagsBits } = require('discord.js');

const refusal = (status, code, message) => () => {
  throw new DiscordAPIError({ code, message }, code, status, 'PATCH', 'https://discord.test', {});
};

const UNKNOWN_CHANNEL = refusal(404, 10003, 'Unknown Channel');
const UNKNOWN_GUILD = refusal(404, 10004, 'Unknown Guild');
const UNKNOWN_MESSAGE = refusal(404, 10008, 'Unknown Message');
const MISSING_PERMISSIONS = refusal(403, 50013, 'Missing Permissions');

const TROUBLE = {
  'answers with a server error': () => {
    throw new HTTPError(503, 'Service Unavailable', 'PATCH', 'https://discord.test', {});
  },
  'does not answer in time': () => {
    throw new DOMException('This operation was aborted', 'AbortError');
  },
  'cannot be reached': () => {
    throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
  },
};

// The server just went down, so the counter, the live message, the alert and the report are all due.
function createDueWorld() {
  const world = createWorld(about(API.down));

  world.message = { id: 1, channel_id: 'c', message_id: 'm', tracked_server_id: 1, mode: 'status', last_updated_at: ago(3), fail_streak: 0 };
  world.report = { id: 1, guild_id: 'g', channel_id: 'c', cadence: 'daily' };
  return world;
}

// As after a restart, when the bot has to ask for the channel first.
const forgetChannels = (world) => world.guild.channels.cache.clear();

// Lets everything go on that waits neither for a timer nor for Discord.
async function settle() {
  for (let i = 0; i < 10; i += 1) {
    await new Promise((resolve) => { setImmediate(resolve); });
  }
}

// Runs something without the pauses the bot makes while it waits for Discord.
async function withoutPauses(work) {
  const { setTimeout: real } = global;
  global.setTimeout = (fn) => real(fn, 0);

  try {
    await work();
  } finally {
    global.setTimeout = real;
  }
}

Object.entries(TROUBLE).forEach(([trouble, fail]) => {
  check(`a counter and a live message are kept while Discord ${trouble}`, async () => {
    const world = createDueWorld();
    const { counter, message } = world;

    world.discord = fail;
    await runRefresher(world, 30);
    forgetChannels(world);
    await runRefresher(world, 30);
    assert.ok(world.counter === counter && world.message === message, 'one was forgotten');
    assert.deepStrictEqual([counter.fail_streak, message.fail_streak], [0, 0]);

    world.discord = () => {};
    await runRefresher(world, 1);
    assert.deepStrictEqual([world.renames, world.edits], [['🔴 --/?'], 1]);
  });
});

Object.entries({ ...TROUBLE, 'does not let the bot in': MISSING_PERMISSIONS }).forEach(([trouble, fail]) => {
  check(`an alert and a report are sent later when Discord ${trouble}`, async () => {
    const world = createDueWorld();
    forgetChannels(world);

    world.discord = fail;
    await runAlerts(world, 10);
    await reportWorker.tick(world.client);
    assert.deepStrictEqual(world.pings, []);

    world.discord = () => {};
    await runAlerts(world, 1);
    await reportWorker.tick(world.client);
    assert.deepStrictEqual(world.pings, ['🔴 Test server went offline', 'Test · daily report']);
  });
});

check('what was deleted on Discord is forgotten, but not after the first answer', async () => {
  const world = createDueWorld();

  world.discord = UNKNOWN_CHANNEL;
  await runRefresher(world, 4);
  assert.ok(world.counter && world.message, 'forgotten too early');
  await runRefresher(world, 1);
  assert.deepStrictEqual([world.counter, world.message], [null, null]);

  forgetChannels(world);
  await runAlerts(world, 1);
  await reportWorker.tick(world.client);
  assert.deepStrictEqual([world.alert.is_active, world.report], [false, null]);

  const other = createDueWorld();
  other.discord = UNKNOWN_MESSAGE;
  await runRefresher(other, 5);
  assert.strictEqual(other.message, null);
});

check('a counter and a live message the bot may not change are kept and rarely tried', async () => {
  const world = createDueWorld();
  const lists = async () => JSON.stringify([await runCommand(world, 'counter', 'list'), await runCommand(world, 'live', 'show')]);
  const notes = async () => (await lists()).split('Discord does not let me change it').length - 1;

  assert.strictEqual(await notes(), 0);

  world.discord = MISSING_PERMISSIONS;
  await runRefresher(world, 120);
  assert.ok(world.counter && world.message, 'one was forgotten');
  assert.ok(world.asked < 30, `${world.asked} tries in two hours`);
  assert.strictEqual(await notes(), 2);

  world.discord = () => {};
  await runRefresher(world, 15);
  assert.deepStrictEqual(world.renames, ['🔴 --/?']);
  assert.ok(world.edits > 0, 'the live message still stands still');
  assert.strictEqual(await notes(), 0);
});

check('a counter the bot may not change is noticed although its number goes back and forth', async () => {
  const world = createDueWorld();
  let requests = 0;

  // Every other time the old name would be right again.
  world.answer = () => {
    requests += 1;
    return about(requests % 2 === 0 ? API.up : API.down)();
  };

  world.discord = MISSING_PERMISSIONS;
  await runRefresher(world, 30);
  assert.ok(world.counter.fail_streak >= 5, `only ${world.counter.fail_streak} refusals counted`);

  // Allowed again while the old name is right. Only asking Discord shows that it works.
  world.answer = about(API.up);
  world.discord = () => {};
  await runRefresher(world, 20);
  assert.strictEqual(world.counter.fail_streak, 0);
});

check('the list shows every alert and which ones are switched off, however many there are', async () => {
  const world = createWorld(about(API.up));
  const list = async () => (await runCommand(world, 'alert', 'list')).embeds[0].data.description;
  const LONG = '1234567890123456789';

  Object.assign(world.alert, { channel_id: LONG, mention_role_id: LONG, cooldown_minutes: 15 });
  assert.doesNotMatch(await list(), /switched off/);

  for (let id = 2; id <= 25; id += 1) {
    world.moreAlerts.push({ ...world.alert, id, is_active: false });
  }

  const text = await list();
  assert.strictEqual(text.match(/#\d+\*\*/g).length, 25);
  assert.strictEqual(text.match(/· ⚠️ switched off/gu).length, 24);
});

check('an alert is only added where the bot may post it, and a ping that reaches nobody is named', async () => {
  const world = createWorld(about(API.up));
  const add = (missing) => {
    world.channel.permissionsFor = () => ({ has: (needed) => ![needed].flat().includes(missing) });
    return runCommand(world, 'alert', 'add');
  };
  let added = 0;

  store.addAlert = async () => {
    added += 1;
    return { ...world.alert, id: added, cooldown_minutes: 15 };
  };

  assert.match(await add(PermissionFlagsBits.ViewChannel), /^I need View Channel/);
  assert.match(await add(PermissionFlagsBits.SendMessages), /^I need .*Send Messages/);
  assert.match(await add(PermissionFlagsBits.EmbedLinks), /^I need .*Embed Links/);
  assert.strictEqual(added, 0);

  assert.doesNotMatch(await add(PermissionFlagsBits.MentionEveryone), /will not notify/);
  world.role = { id: 'staff', mentionable: false };
  assert.match(await add(PermissionFlagsBits.MentionEveryone), /will not notify .*Allow anyone to @mention this role/);
  assert.doesNotMatch(await add(), /will not notify/);
  world.role.mentionable = true;
  assert.doesNotMatch(await add(PermissionFlagsBits.MentionEveryone), /will not notify/);
  world.role = { id: world.guild.id, mentionable: false };
  assert.match(await add(), /will not notify .*Choose another role/);
  assert.strictEqual(added, 5);
});

check('nothing is asked about a guild that Discord has trouble with', async () => {
  const world = createDueWorld();

  world.guild.available = false;
  forgetChannels(world);
  world.discord = UNKNOWN_CHANNEL;
  await runRefresher(world, 10);
  await runAlerts(world, 5);
  await reportWorker.tick(world.client);
  assert.strictEqual(world.asked, 0);
  assert.ok(world.counter && world.message && world.alert.is_active && world.report, 'something was forgotten');
});

check('a guild only counts as left when Discord says so', async () => {
  const world = createDueWorld();
  world.client.guilds.cache.clear();

  world.discord = TROUBLE['answers with a server error'];
  await runRefresher(world, 10);
  assert.strictEqual(world.left, false);

  world.discord = UNKNOWN_GUILD;
  await runRefresher(world, 1);
  assert.strictEqual(world.left, true);
});

check('a rename that has to wait is not queued twice and holds up nothing else', async () => {
  const world = createDueWorld();
  let finish;

  world.channel.setName = (name) => {
    world.renames.push(name);
    return new Promise((resolve) => { finish = resolve; });
  };

  await withoutPauses(() => runRefresher(world, 5));
  assert.deepStrictEqual([world.renames.length, world.edits], [1, 3]);

  finish();
  world.answer = about(API.up);
  await withoutPauses(() => runRefresher(world, 3));
  assert.deepStrictEqual(world.renames, ['🔴 --/?', '🟢 12/32']);
});

check('two runs at once write and send everything only once', async () => {
  const world = createDueWorld();
  const { setName } = world.channel;

  world.channel.setName = async (name) => {
    await new Promise((resolve) => { setTimeout(resolve, 20); });
    return setName(name);
  };

  const twice = (job) => Promise.all([job.tick(world.client), job.tick(world.client)]);
  await Promise.all([twice(refresher), twice(alerts), twice(reportWorker)]);
  assert.deepStrictEqual([world.renames.length, world.edits], [1, 1]);
  assert.deepStrictEqual(world.pings.sort(), ['Test · daily report', '🔴 Test server went offline']);
});

check('an alert that is still on its way is not sent again, and holds up no other', async () => {
  const world = createWorld(about(API.down));
  let tries = 0;

  world.moreAlerts.push({ ...world.alert, id: 2, channel_id: 'stuck' });
  world.guild.channels.cache.set('stuck', {
    send: () => {
      tries += 1;
      return new Promise(() => {});
    },
  });

  // A pass is only over once its messages are out, and one of them never is.
  const startPass = async (answer) => {
    world.answer = about(answer);
    alerts.tick(world.client);
    await settle();
    wait(2);
  };

  await startPass(API.down);
  await startPass(API.up);
  await startPass(API.down);
  assert.deepStrictEqual(world.pings, ['🔴 Test server went offline', '🔴 Test server went offline']);
  assert.strictEqual(tries, 1);

  // What never comes back does not keep its place for good.
  world.guild.channels.cache.set('stuck', world.channel);
  wait(60);
  await startPass(API.down);
  assert.strictEqual(world.pings.length, 3);
});

check('an alert that gets out while the next pass is starting is not sent again', async () => {
  const world = createWorld(about(API.down));
  const { send } = world.channel;
  const { rows } = db;
  let finish;

  // Discord has the message, but its answer is still on its way.
  world.channel.send = async (message) => {
    await send(message);
    await new Promise((resolve) => { finish = resolve; });
  };

  alerts.tick(world.client);
  await settle();
  wait(2);

  // It arrives when the next pass has just read that this alert was not sent yet.
  world.channel.send = send;
  db.rows = async (sql) => {
    const read = await rows(sql);
    finish();
    await settle();
    return read;
  };

  await alerts.tick(world.client);
  assert.deepStrictEqual(world.pings, ['🔴 Test server went offline']);
  assert.strictEqual(world.alert.last_state, 'down');
});

check('Discord can tell a message that is sent again from a new one', async () => {
  const world = createDueWorld();
  const { report } = world;
  const { send } = world.channel;
  const nonces = [];

  world.channel.send = (message) => {
    nonces.push(message.enforceNonce && message.nonce);
    return send(message);
  };

  // It may well have taken the first two, although the bot got no answer.
  const sendLate = async (job) => {
    world.discord = TROUBLE['does not answer in time'];
    await repeat(job, world, 2, 2);
    world.discord = () => {};
    await repeat(job, world, 1, 2);
  };

  await sendLate(alerts);
  await sendLate(reportWorker);

  // The same words again, but this time they are news.
  world.answer = about(API.up);
  await runAlerts(world, 1);
  world.answer = about(API.down);
  await runAlerts(world, 1);
  world.report = { ...report, last_sent_at: ago(0) };
  await reportWorker.tick(world.client);

  for (const kind of ['status', 'list', 'graph', 'status', 'list', 'graph']) {
    await runCommand(world, 'live', kind);
  }

  // The same letter stands for the same nonce.
  const different = [...new Set(nonces)];
  const letters = nonces.map((nonce) => 'abcdefghij'[different.indexOf(nonce)]).join('');
  assert.strictEqual(letters, 'aaabbbcdefghij');
  assert.ok(different.every((nonce) => /^[0-9a-f]{1,25}$/.test(nonce)), 'Discord takes 25 characters at most');
});

check('the bot may rename the voice counter it creates, and says so when it may not', async () => {
  const world = createWorld(about(API.up));
  const attached = [];
  let made;

  world.guild.channels.create = async (options) => {
    made = options;
    return { id: 'new' };
  };
  store.addCounter = async ({ channelId }) => { attached.push(channelId); };

  await runCommand(world, 'counter', 'create');
  assert.deepStrictEqual(attached, ['new']);
  assert.deepStrictEqual(made.permissionOverwrites, [
    { id: 'everyone', deny: [PermissionFlagsBits.Connect] },
    { id: 'bot', allow: [PermissionFlagsBits.Connect] },
  ]);

  world.channel.manageable = false;
  assert.match(await runCommand(world, 'counter', 'attach'), /I may not rename/);

  world.guild.members.me.permissions.has = (needed) => ![needed].flat().includes(PermissionFlagsBits.Connect);
  assert.match(await runCommand(world, 'counter', 'create'), /I need .*Connect/);
  assert.deepStrictEqual(attached, ['new']);
});

// --- A bot you run yourself -------------------------------------------------

check('a bot you run yourself has every feature in every Discord', async () => {
  const rows = [{ guild_id: 'g' }, { guild_id: 'h' }];
  assert.deepStrictEqual(await entitlement.onlyPro(rows), rows);
  assert.strictEqual((await entitlement.getGuildPlan('g')).isPro, true);
});

check('a bot you run yourself does not offer you Pro', async () => {
  const world = createWorld(about(API.up));
  const texts = JSON.stringify([
    commands.toJSON(),
    await runCommand(world, 'help'),
    await runCommand(world, 'dashboard'),
  ]);
  assert.doesNotMatch(texts, /\(Pro\)|Get Pro|Manage plan|free trial/);

  let answer;
  const plan = await entitlement.getGuildPlan('g');
  await shared.denyWithUpsell({ reply: async (message) => { answer = message; } }, 'That is the limit.', plan);
  assert.deepStrictEqual(answer, { content: 'That is the limit.', flags: shared.EPHEMERAL });
});

// --- Games catalogue --------------------------------------------------------

const games = require('../src/lib/games');

check('the games catalogue loads and searches', () => {
  games.load();
  assert.ok(games.count() > 100, `only ${games.count()} games loaded`);
  assert.strictEqual(games.isValidGame('counterstrike16'), true);
  assert.strictEqual(games.isValidGame('not-a-game'), false);
  assert.ok(games.search('counter').length > 0);

  // Empty search returns the curated popular list first; every id in it must
  // exist, or autocomplete offers a game the API will reject.
  const defaults = games.search('', 25);
  defaults.forEach((game) => assert.ok(games.isValidGame(game.id), `${game.id} is not in the catalogue`));
});

check('games without readings are not offered', () => {
  games.load();
  // The list from the API has them too.
  games.replace(games.all());

  const offered = new Set(games.search('', 1000).map((game) => game.id));
  assert.strictEqual(games.count(), offered.size);
  assert.strictEqual(games.count(), games.all().length - games.WITHOUT_READINGS.size);

  games.WITHOUT_READINGS.forEach((id) => {
    assert.ok(games.getGame(id), `${id} is not in the catalogue`);
    assert.ok(!offered.has(id), `${id} is offered`);
    assert.ok(!games.search(id, 1000).some((game) => game.id === id), `${id} is offered in a search`);
    assert.strictEqual(games.isValidGame(id.toUpperCase()), false);
  });

  // A server that was added earlier still shows the name of its game.
  assert.strictEqual(games.gameName('palworld'), 'Palworld');
});

// --- Result -----------------------------------------------------------------

let current = null;

// Node simply stops when a check waits for something that never comes. That is no success.
process.exitCode = 1;
process.on('exit', () => {
  if (current) {
    console.log(`FAIL ${current}: it never came to an end.`);
  }
});

(async () => {
  let failed = 0;

  for (const { name, fn } of checks) {
    current = name;

    try {
      await fn();
      console.log(`ok   ${name}`);
    } catch (error) {
      failed += 1;
      console.error(`FAIL ${name}: ${error.message}`);
    }
  }

  current = null;

  if (failed > 0) {
    console.error(`\n${failed} check(s) failed.`);
    process.exit(1);
  }

  console.log('\nAll checks passed.');
  process.exitCode = 0;
})();
