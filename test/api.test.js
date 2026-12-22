import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import pg from 'pg';
import { createApp } from '../src/app.js';
import { ingest } from '../src/mqtt/ingest.js';

async function setup(t) {
  const queries = [];
  const publications = [];
  const pool = {
    async query(text, values) {
      queries.push(typeof text === 'string' ? { text, values } : text);
      return { rows: [], rowCount: 1 };
    },
  };
  const mqtt = {
    connected: true,
    publish(topic, payload, options, callback) {
      publications.push({ topic, payload: JSON.parse(payload), options });
      callback();
    },
  };
  const server = createApp(pool, mqtt).listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { base: `http://127.0.0.1:${server.address().port}`, queries, publications, mqtt, pool };
}

test('parameterizes filters and rejects invalid query parameters', async (t) => {
  const { base, queries } = await setup(t);
  let response = await fetch(`${base}/api/devices/tower_1/relay-logs?pump=pump_a&action=ON&limit=5&from=2026-01-01T00%3A00%3A00Z`);
  assert.equal(response.status, 200);
  assert.deepEqual(queries[0].values, ['tower_1', 'pump_a', 'ON', '2026-01-01T00:00:00Z', 5]);
  assert.match(queries[0].text, /pump = \$2/);
  response = await fetch(`${base}/api/devices/tower_1/relay-logs?pump=pump_a%27%20OR%201%3D1`);
  assert.equal(response.status, 400);
  response = await fetch(`${base}/api/devices/tower_1/telemetry?limit=0`);
  assert.equal(response.status, 400);
  response = await fetch(`${base}/api/devices/tower_1/telemetry?from=2026-01-01`);
  assert.equal(response.status, 400);
  assert.equal(queries.length, 1);
});

test('publishes valid commands and rejects ambiguous and malformed commands', async (t) => {
  const { base, publications, mqtt } = await setup(t);
  const url = `${base}/api/devices/tower_1/cmd/relay`;
  const post = (body) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
  let response = await post(JSON.stringify({ pump: 'pump_a', state: true, duration_ms: 1000 }));
  assert.equal(response.status, 202);
  assert.deepEqual(publications[0], {
    topic: 'hydroponic/tower_1/cmd/relay',
    payload: { pump: 'pump_a', state: true, duration_ms: 1000 },
    options: { qos: 0, retain: false },
  });
  response = await post(JSON.stringify({ all_off: true }));
  assert.equal(response.status, 202);
  response = await post(JSON.stringify({ channel: 1, pump: 'pump_b', state: true }));
  assert.equal(response.status, 400);
  response = await post('{');
  assert.equal(response.status, 400);
  mqtt.connected = false;
  response = await post(JSON.stringify({ all_off: true }));
  assert.equal(response.status, 503);
  assert.equal(publications.length, 2);
});

test('preserves relay durations as numbers without adding a default', async (t) => {
  const { base, publications } = await setup(t);
  const post = (body) => fetch(`${base}/api/devices/hydro_tower_01/cmd/relay`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  for (const duration of [5000, '10000', 0, '4294967295']) {
    assert.equal((await post({ pump: 'pump_a', state: true, duration_ms: duration })).status, 202);
  }
  assert.equal((await post({ pump: 'pump_water', state: true })).status, 202);
  assert.deepEqual(publications.map(({ topic, payload }) => [topic, payload.duration_ms]), [
    ['hydroponic/hydro_tower_01/cmd/relay', 5000],
    ['hydroponic/hydro_tower_01/cmd/relay', 10000],
    ['hydroponic/hydro_tower_01/cmd/relay', 0],
    ['hydroponic/hydro_tower_01/cmd/relay', 4294967295],
    ['hydroponic/hydro_tower_01/cmd/relay', undefined],
  ]);
  for (const duration of [null, '', '  ', 'NaN', 'Infinity', true, [], -1, 1.5, 4294967296]) {
    assert.equal((await post({ pump: 'pump_a', state: true, duration_ms: duration })).status, 400);
  }
  assert.equal((await post({ pump: 'pump_a', state: false, duration_ms: 5000 })).status, 400);
  assert.equal(publications.length, 5);
});

test('forwards an optional command source and rejects values the log column cannot hold', async (t) => {
  const { base, publications } = await setup(t);
  const post = (body) => fetch(`${base}/api/devices/hydro_tower_01/cmd/relay`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const commands = [
    { pump: 'pump_a', state: true, duration_ms: 10000, source: 'MANUAL_WEB' },
    { all_off: true, source: 'AUTO' },
  ];
  for (const body of commands) assert.equal((await post(body)).status, 202);
  assert.deepEqual(publications.map(({ payload }) => payload), commands);
  for (const source of [null, '', 'manual web', 1, 'A'.repeat(33)]) {
    assert.equal((await post({ pump: 'pump_a', state: true, source })).status, 400);
  }
  assert.equal((await post({ all_off: true, state: false })).status, 400);
  assert.equal(publications.length, 2);
});

test('exports the training view as filtered JSON or CSV without truncating', async (t) => {
  const { base, pool } = await setup(t);
  const queries = [];
  const row = { device_id: 'hydro_tower_01', recorded_at: new Date('2026-12-01T00:00:00Z'), hst: -1, reason: '=1+1, "x"', estimated_ml_calc: null };
  let rows = [row];
  pool.query = async (query) => {
    queries.push(query);
    return { rows, fields: Object.keys(row).map((name) => ({ name })) };
  };
  const url = `${base}/api/export/training-relay-events`;

  let response = await fetch(`${url}?device_id=hydro_tower_01&batch_id=2&from=2026-12-01T00:00:00Z&to=2026-12-02T00:00:00Z`);
  assert.equal(response.status, 200);
  assert.equal((await response.json())[0].device_id, 'hydro_tower_01');
  assert.match(queries[0].text, /WHERE device_id = \$1 AND batch_id = \$2 AND recorded_at >= \$3 AND recorded_at <= \$4 ORDER BY/);
  assert.deepEqual(queries[0].values, ['hydro_tower_01', '2', '2026-12-01T00:00:00Z', '2026-12-02T00:00:00Z', 100001]);

  response = await fetch(`${url}?format=csv`);
  assert.match(response.headers.get('content-type'), /text\/csv/);
  assert.match(response.headers.get('content-disposition'), /training_relay_events\.csv/);
  assert.equal(await response.text(),
    'device_id,recorded_at,hst,reason,estimated_ml_calc\r\nhydro_tower_01,2026-12-01T00:00:00.000Z,-1,"\'=1+1, ""x""",\r\n');
  assert.doesNotMatch(queries[1].text, /WHERE/);

  for (const query of ['format=xml', 'batch_id=0', 'batch_id=1%20OR%201', 'device_id=a%27', 'from=2026-12-01', 'limit=5']) {
    assert.equal((await fetch(`${url}?${query}`)).status, 400, query);
  }
  assert.equal(queries.length, 2);

  rows = new Array(100001).fill(row);
  assert.equal((await fetch(url)).status, 400);
  pool.query = async () => { throw Object.assign(new Error('relation does not exist'), { code: '42P01' }); };
  assert.equal((await fetch(url)).status, 503);
});

// Runs the real migrations against a development database inside a transaction that is always rolled back.
test('migrations let ingest store devices and relay context that the API returns', {
  skip: !process.env.TEST_DATABASE_URL && 'set TEST_DATABASE_URL to run against a development database',
}, async (t) => {
  const client = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL, connectionTimeoutMillis: 5000 });
  await client.connect();
  t.after(async () => {
    await client.query('ROLLBACK');
    await client.end();
  });
  const migrations = [];
  for (const file of ['001_training_context.sql', '002_relay_context_trigger.sql']) {
    const sql = await readFile(new URL(`../migrations/${file}`, import.meta.url), 'utf8');
    migrations.push(sql.replace(/^(BEGIN|COMMIT);\s*$/gm, ''));
    assert.doesNotMatch(migrations.at(-1), /COMMIT/);
  }
  await client.query('BEGIN');
  for (const sql of [...migrations, migrations[1]]) await client.query(sql);

  const savepoints = { BEGIN: 'SAVEPOINT ingest', COMMIT: 'RELEASE SAVEPOINT ingest', ROLLBACK: 'ROLLBACK TO SAVEPOINT ingest' };
  const db = {
    query: (text, values) => client.query(text, values),
    connect: async () => ({ query: (text, values) => client.query(savepoints[text] ?? text, values), release() {} }),
  };
  const device = 'migration_test_tower';
  const send = (kind, data) => ingest(db, `hydroponic/${device}/${kind}`, Buffer.from(JSON.stringify(data)));
  const deviceName = async () => (await client.query('SELECT name FROM devices WHERE device_id = $1', [device])).rows[0].name;

  await send('telemetry', { mode: 'MANUAL', relays: { pump_a: false } });
  assert.equal(await deviceName(), device);
  await client.query("UPDATE devices SET name = 'Tower' WHERE device_id = $1", [device]);
  await send('telemetry', { mode: 'MANUAL', relays: { pump_a: false } });
  assert.equal(await deviceName(), 'Tower');

  const batch = (await client.query(
    `INSERT INTO crop_batches (device_id, crop_name, planted_at)
     VALUES ($1, 'test', (NOW() AT TIME ZONE 'Asia/Jakarta')::date - 9) RETURNING batch_id`,
    [device],
  )).rows[0].batch_id;
  const calibrations = (await client.query(
    `INSERT INTO pump_calibrations (device_id, pump_key, ml_per_ms, effective_from) VALUES
     ($1, 'pump_a', 0.001, '2000-01-01'), ($1, 'pump_a', 0.002, '2001-01-01'),
     ($1, 'pump_a', 0.009, '2999-01-01'), ($1, 'pump_b', 0.004, '2999-01-01')
     RETURNING calibration_id`,
    [device],
  )).rows.map((row) => row.calibration_id);

  const base = { mode: 'MANUAL', channel: 1, pump: 'pump_a', source: 'MANUAL_MQTT' };
  await send('event', { ...base, action: 'ON', water_before: 35 });
  await send('event', { ...base, action: 'OFF', duration_ms: 5000, water_after: 34 });
  // Before planting and before any calibration took effect; then explicit values.
  await client.query(
    `INSERT INTO relay_state_logs (device_id, mode, channel, pump, action, is_active, duration_ms, recorded_at, calibration_id, estimated_ml) VALUES
     ($1, 'MANUAL', 2, 'pump_b', 'OFF', false, 1000, '2000-01-01T00:00:00Z', NULL, NULL),
     ($1, 'MANUAL', 2, 'pump_b', 'OFF', false, 1000, '2000-01-02T00:00:00Z', $2, 7)`,
    [device, calibrations[0]],
  );

  const stored = (await client.query(
    'SELECT batch_id, calibration_id, hst_at_event, water_level_at_event, estimated_ml FROM relay_state_logs WHERE device_id = $1 ORDER BY recorded_at, id',
    [device],
  )).rows.map((row) => Object.values(row));
  assert.deepEqual(stored, [
    [batch, calibrations[3], 0, null, '4.000'],
    [batch, calibrations[0], 0, null, '7.000'],
    [batch, calibrations[1], 9, '35.00', null],
    [batch, calibrations[1], 9, '34.00', '10.000'],
  ]);

  const api = await setup(t);
  api.pool.query = db.query;
  const exported = await (await fetch(`${api.base}/api/export/training-relay-events?device_id=${device}&batch_id=${batch}`)).json();
  assert.deepEqual(exported.map((row) => row.estimated_ml_calc), ['4.000', '7.000', null, '10.000']);
  const [run] = await (await fetch(`${api.base}/api/devices/${device}/relay-runs?pump=pump_a`)).json();
  assert.deepEqual([run.calibration_id, run.hst, run.estimated_ml_calc], [calibrations[1], 9, '10.000']);
});

test('health reports MQTT disconnection', async (t) => {
  const { base, mqtt, pool } = await setup(t);
  assert.equal((await fetch(`${base}/health`)).status, 200);
  mqtt.connected = false;
  assert.equal((await fetch(`${base}/health`)).status, 503);
  pool.query = async () => { throw new Error('database offline'); };
  const response = await fetch(`${base}/health`);
  assert.equal(response.status, 503);
  assert.equal((await response.json()).database, 'disconnected');
});

test('serves dashboard assets without intercepting API routes', async (t) => {
  const { base } = await setup(t);
  const index = await fetch(`${base}/`);
  assert.equal(index.status, 200);
  assert.match(index.headers.get('content-type'), /text\/html/);
  assert.equal(index.headers.get('cache-control'), 'no-cache');
  const html = await index.text();
  assert.match(html, /Kontrol pompa/);
  const assets = [
    html.match(/<link[^>]+href="([^"]+)"/)[1],
    html.match(/<script[^>]+src="([^"]+)"/)[1],
  ];
  for (const asset of assets) {
    const url = new URL(asset, `${base}/`);
    assert.ok(url.searchParams.get('v'));
    const response = await fetch(url);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-cache');
  }
  const missing = await fetch(`${base}/api/missing`);
  assert.equal(missing.status, 404);
  assert.deepEqual(await missing.json(), { error: 'Not found' });
});

test('dashboard resolves assets and API requests within its deployment path', async () => {
  const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
  const script = await readFile(new URL('../public/app.js', import.meta.url), 'utf8');
  const stylesheet = html.match(/<link[^>]+href="([^"]+)"/)[1];
  const scriptPath = html.match(/<script[^>]+src="([^"]+)"/)[1];
  const home = html.match(/<a class="brand" href="([^"]+)"/)[1];

  for (const prefix of ['/', '/monitoring-tower/']) {
    const page = `https://example.com${prefix}`;
    assert.equal(new URL(stylesheet, page).pathname, `${prefix}styles.css`);
    assert.equal(new URL(scriptPath, page).pathname, `${prefix}app.js`);
    assert.equal(new URL(home, page).pathname, prefix);

    const calls = [];
    function element() {
      return {
        value: 'hydro_tower_01', options: [{ value: 'hydro_tower_01' }],
        addEventListener() {}, setAttribute() {}, replaceChildren() {}, append() {},
        querySelector() { return element(); },
        querySelectorAll() { return [element(), element()]; },
      };
    }
    const elements = new Map();
    const document = {
      querySelector(selector) {
        if (!elements.has(selector)) elements.set(selector, element());
        return elements.get(selector);
      },
      querySelectorAll() { return []; },
      createElement: element,
      createTextNode(text) { return text; },
    };
    const context = {
      document, AbortController, setTimeout, clearTimeout,
      setInterval() {}, clearInterval() {},
      fetch: async (path, options = {}) => {
        calls.push({ url: new URL(path, page), method: options.method ?? 'GET' });
        return { ok: true, status: options.method === 'POST' ? 202 : 200, json: async () => [] };
      },
    };
    runInNewContext(script, context);
    await new Promise((resolve) => setImmediate(resolve));
    await runInNewContext("sendCommand({ all_off: true }, {})", context);
    assert.deepEqual(calls.slice(0, 4).map(({ url, method }) => [method, url.pathname + url.search]), [
      ['GET', `${prefix}api/devices`],
      ['GET', `${prefix}api/devices/hydro_tower_01/telemetry?limit=100`],
      ['GET', `${prefix}api/devices/hydro_tower_01/relay-logs?limit=10`],
      ['POST', `${prefix}api/devices/hydro_tower_01/cmd/relay`],
    ]);
  }
});

test('dashboard displays telemetry for the selected device and handles empty or failed requests', async () => {
  const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
  assert.match(html, /<h3>Aktivitas terakhir<\/h3>[\s\S]*id="log-body"[\s\S]*<h3>Log telemetri<\/h3>[\s\S]*id="telemetry-log-body"/);
  assert.doesNotMatch(html, /role="tab|<div class="log-group"[^>]*hidden/);
  const script = await readFile(new URL('../public/app.js', import.meta.url), 'utf8');
  const elements = new Map();
  function element() {
    return {
      value: '', options: [], children: [], attributes: {}, listeners: {},
      addEventListener(type, handler) { this.listeners[type] = handler; },
      setAttribute(name, value) { this.attributes[name] = value; },
      replaceChildren(...children) { this.children = children; },
      append(...children) { this.children.push(...children); },
      focus() { this.focused = true; },
      querySelector() { return element(); },
      querySelectorAll() { return [element(), element()]; },
    };
  }
  const document = {
    querySelector(selector) {
      if (!elements.has(selector)) elements.set(selector, element());
      return elements.get(selector);
    },
    querySelectorAll() { return []; },
    createElement: element,
    createTextNode(text) { return text; },
  };
  const selector = document.querySelector('#device-select');
  selector.value = 'tower_1';
  selector.options = [{ value: 'tower_1' }];
  let failTelemetry = false;
  const calls = [];
  const context = {
    document, AbortController, setTimeout, clearTimeout,
    setInterval() {}, clearInterval() {},
    Option: function (label, value) { this.value = value; },
    fetch: async (path) => {
      calls.push(path);
      if (path === './api/devices') return { ok: true, json: async () => [{ device_id: 'tower_1' }, { device_id: 'tower_2' }] };
      if (path.includes('/telemetry?')) {
        if (failTelemetry) return { ok: false, status: 500 };
        const rows = path.includes('tower_1') ? [{
          mode: 'MANUAL', uptime_ms: '10000', ph: '6.5', water_temp_c: null,
          water_level_cm: 0, relays: { pump_a: true, pump_b: false },
        }] : [];
        return { ok: true, json: async () => rows };
      }
      return { ok: true, json: async () => [] };
    },
  };
  runInNewContext(script, context);
  await new Promise((resolve) => setImmediate(resolve));
  const body = elements.get('#telemetry-log-body');

  assert.deepEqual(body.children[0].children.map((cell) => cell.textContent),
    ['-', 'MANUAL', '10000', '6.5', '-', '-', '-', '-', '-', '0', '-', 'pump_a: ON, pump_b: OFF']);

  selector.value = 'tower_2';
  selector.listeners.change();
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(calls.includes('./api/devices/tower_2/telemetry?limit=100'));
  assert.equal(body.children[0].children[0].textContent, 'Belum ada data telemetri.');
  assert.equal(body.children[0].children[0].colSpan, 12);

  failTelemetry = true;
  await runInNewContext('refresh()', context);
  assert.equal(body.children[0].children[0].textContent, 'Gagal memuat data telemetri.');
});
