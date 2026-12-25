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

// Runs the real migrations inside a transaction that is always rolled back.
async function migratedDatabase(t) {
  const client = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL, connectionTimeoutMillis: 5000 });
  await client.connect();
  t.after(async () => {
    await client.query('ROLLBACK');
    await client.end();
  });
  const migrations = [];
  for (const file of ['001_training_context.sql', '002_relay_context_trigger.sql', '003_batch_lifecycle.sql', '004_calibration_revisions.sql']) {
    const sql = await readFile(new URL(`../migrations/${file}`, import.meta.url), 'utf8');
    migrations.push(sql.replace(/^(BEGIN|COMMIT);\s*$/gm, ''));
    assert.doesNotMatch(migrations.at(-1), /^COMMIT/m);
  }
  await client.query('BEGIN');
  for (const sql of [...migrations, ...migrations.slice(1)]) await client.query(sql);
  return client;
}

const needsDatabase = { skip: !process.env.TEST_DATABASE_URL && 'set TEST_DATABASE_URL to run against a development database' };

test('migrations let ingest store devices and relay context that the API returns', needsDatabase, async (t) => {
  const client = await migratedDatabase(t);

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
    `INSERT INTO pump_calibrations (device_id, pump_key, ml_per_ms, effective_from, is_active) VALUES
     ($1, 'pump_a', 0.001, '2000-01-01', FALSE), ($1, 'pump_a', 0.002, '2001-01-01', TRUE),
     ($1, 'pump_a', 0.009, '2999-01-01', FALSE), ($1, 'pump_b', 0.004, '2999-01-01', TRUE)
     RETURNING calibration_id`,
    [device],
  )).rows.map((row) => row.calibration_id);

  const base = { mode: 'MANUAL', channel: 1, pump: 'pump_a', source: 'MANUAL_MQTT', boot_id: 'AB12CD34-1234' };
  await send('event', { ...base, action: 'ON', reason: 'MQTT_MANUAL_ON', seq: 1, water_before: 35 });
  await send('event', { ...base, action: 'OFF', reason: 'MANUAL_DURATION_FINISHED', seq: 2, duration_ms: 5000, water_after: 34 });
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
  assert.deepEqual(
    [run.batch_id, run.duration_ms, run.boot_id, run.seq, run.reason, run.start_seq, run.start_reason],
    [batch, '5000', 'AB12CD34-1234', '2', 'MANUAL_DURATION_FINISHED', '1', 'MQTT_MANUAL_ON'],
  );
  const columns = ['batch_id', 'hst', 'calibration_id', 'boot_id', 'seq', 'reason', 'duration_ms', 'estimated_ml_calc'];
  const off = exported.at(-1);
  assert.deepEqual(columns.map((column) => off[column]),
    [batch, 9, calibrations[1], 'AB12CD34-1234', '2', 'MANUAL_DURATION_FINISHED', '5000', '10.000']);
  assert.equal(exported.at(-2).estimated_ml_calc, null, 'ON rows carry no dose estimate');
  const csv = await (await fetch(`${api.base}/api/export/training-relay-events?format=csv&device_id=${device}&batch_id=${batch}`)).text();
  const [header, ...lines] = csv.trim().split('\r\n').map((line) => line.split(','));
  assert.deepEqual(columns.map((column) => lines.at(-1)[header.indexOf(column)]),
    [String(batch), '9', String(calibrations[1]), 'AB12CD34-1234', '2', 'MANUAL_DURATION_FINISHED', '5000', '10.000']);

  api.pool.connect = db.connect;
  const post = async (path, body, type = 'application/json') => {
    const response = await fetch(`${api.base}/api/batches/${path}`, {
      method: 'POST', headers: { 'content-type': type }, body: JSON.stringify(body),
    });
    return [response.status, await response.json()];
  };
  const activeIds = async () => (await (await fetch(`${api.base}/api/batches?device_id=${device}`)).json())
    .filter((item) => item.is_active).map((item) => item.batch_id);
  const latestEventBatch = async () => (await client.query(
    'SELECT batch_id FROM v_training_relay_events WHERE device_id = $1 ORDER BY id DESC LIMIT 1', [device],
  )).rows[0].batch_id;
  const dose = () => send('event', { ...base, action: 'OFF', duration_ms: 1000 });

  const [startStatus, started] = await post('start', { device_id: device, batch_code: 'B-2', notes: ' second ' });
  assert.equal(startStatus, 201);
  assert.deepEqual([started.ended.batch_id, started.batch.notes], [batch, 'second']);
  assert.ok(started.ended.ended_at);
  assert.deepEqual(await activeIds(), [started.batch.batch_id]);
  await dose();
  assert.equal(await latestEventBatch(), started.batch.batch_id);

  // A rejected start must roll back the deactivation of the current batch.
  assert.equal((await post('start', { device_id: device, batch_code: 'B-2' }))[0], 409);
  assert.deepEqual(await activeIds(), [started.batch.batch_id]);
  assert.equal((await post('start', { device_id: 'unknown_tower', batch_code: 'B-3' }))[0], 404);
  assert.equal((await post(`${batch}/end`, {}))[0], 409);
  assert.equal((await post(`${started.batch.batch_id}/end`, {}, 'text/plain'))[0], 400);

  const [endStatus, ended] = await post(`${started.batch.batch_id}/end`, {});
  assert.equal(endStatus, 200);
  assert.deepEqual(ended.summary, [{ pump: 'pump_a', runs: 1, duration_ms: '1000', estimated_ml: '2.000' }]);
  assert.deepEqual(await activeIds(), []);
  assert.match((await post(`${started.batch.batch_id}/end`, {}))[1].error, /no active batch/);
  const notes = await client.query(
    "SELECT count(*)::int AS n FROM system_annotations WHERE device_id = $1 AND event_type = 'BATCH_END'", [device],
  );
  assert.equal(notes.rows[0].n, 2);

  await dose();
  assert.equal(await latestEventBatch(), null);
  await post('start', { device_id: device, batch_code: 'B-4' });
  assert.equal(await latestEventBatch(), null, 'events between batches must not move into the next batch');
  assert.equal((await client.query('SELECT name FROM devices WHERE device_id = $1', [device])).rows[0].name, 'Tower');

  const snapshot = async () => (await client.query(
    'SELECT id, calibration_id, estimated_ml_calc FROM v_training_relay_events WHERE device_id = $1 ORDER BY id', [device],
  )).rows;
  const eventsBefore = await snapshot();
  const runsBefore = await (await fetch(`${api.base}/api/devices/${device}/relay-runs`)).json();
  const revise = async (body) => {
    const response = await fetch(`${api.base}/api/calibrations`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    return [response.status, await response.json()];
  };
  const [status, saved] = await revise({ device_id: device, pump: 'pump_a', ml_per_ms: 0.005, method: 'Timbangan' });
  assert.equal(status, 201);
  assert.deepEqual([saved.calibration.is_active, saved.previous.is_active, saved.previous.calibration_id],
    [true, false, calibrations[1]]);
  assert.equal(saved.previous.effective_to, saved.calibration.effective_from);
  assert.equal((await revise({ device_id: 'unknown_tower', pump: 'pump_a', ml_per_ms: 0.005 }))[0], 404);
  const overview = await (await fetch(`${api.base}/api/calibrations?device_id=${device}`)).json();
  assert.deepEqual(overview.map((item) => [item.pump, item.channel]),
    [['pump_a', 1], ['pump_b', 2], ['ph_up', 3], ['ph_down', 4], ['pump_water', 5]]);
  assert.equal(overview[0].active.calibration_id, saved.calibration.calibration_id);
  assert.equal(overview[0].history.length, 4);
  assert.equal(overview[0].history.filter((item) => item.is_active).length, 1);
  assert.equal(overview[0].history.find((item) => item.calibration_id === calibrations[1]).ml_per_ms, '0.002000');

  assert.deepEqual(await snapshot(), eventsBefore);
  assert.deepEqual(await (await fetch(`${api.base}/api/devices/${device}/relay-runs`)).json(), runsBefore);
  // NOW() is frozen inside this test transaction, so the later event is stamped explicitly.
  await client.query(
    `INSERT INTO relay_state_logs (device_id, mode, channel, pump, action, is_active, duration_ms, recorded_at)
     VALUES ($1, 'MANUAL', 1, 'pump_a', 'OFF', false, 1000, clock_timestamp())`, [device],
  );
  const latest = (await snapshot()).at(-1);
  assert.deepEqual([latest.calibration_id, latest.estimated_ml_calc], [saved.calibration.calibration_id, '5.000']);
  const newest = await (await fetch(`${api.base}/api/devices/${device}/training-events?limit=2`)).json();
  assert.equal(newest.length, 2);
  assert.equal(newest[0].id, latest.id);

  for (const sql of [
    'UPDATE pump_calibrations SET ml_per_ms = 0.5 WHERE device_id = $1',
    'UPDATE pump_calibrations SET is_active = TRUE WHERE device_id = $1 AND NOT is_active',
    'DELETE FROM pump_calibrations WHERE device_id = $1',
  ]) {
    await client.query('SAVEPOINT audit');
    await assert.rejects(client.query(sql, [device]), /append-only/, sql);
    await client.query('ROLLBACK TO SAVEPOINT audit');
  }
});

test('time series export keeps every interval and never mixes batches', needsDatabase, async (t) => {
  const client = await migratedDatabase(t);
  const device = 'series_test_tower';
  await client.query('INSERT INTO devices (device_id) VALUES ($1)', [device]);
  const addBatch = async (code, startedAt, endedAt, active) => (await client.query(
    `INSERT INTO crop_batches (device_id, batch_code, crop_name, planted_at, started_at, ended_at, is_active)
     VALUES ($1::text, $2::text, $2::text, '2025-12-31', COALESCE($3::timestamptz, NOW() - INTERVAL '3 minutes'), $4, $5) RETURNING batch_id`,
    [device, code, startedAt, endedAt, active],
  )).rows[0].batch_id;
  // A has no ended_at (saved before 003), so the next batch must bound its window.
  const first = await addBatch('A', '2026-01-01T00:00:00Z', null, false);
  const second = await addBatch('B', '2026-01-01T00:10:00Z', '2026-01-01T00:20:00Z', false);
  const active = await addBatch('C', null, null, true);
  await client.query(
    "INSERT INTO pump_calibrations (device_id, pump_key, ml_per_ms, effective_from) VALUES ($1, 'pump_a', 0.002, '2025-01-01')",
    [device],
  );
  const addTelemetry = (at, ph) => client.query(
    `INSERT INTO telemetry_logs (device_id, mode, ph, relays, recorded_at)
     VALUES ($1, 'MANUAL', $2, '{}', COALESCE($3::timestamptz, NOW() - INTERVAL '1 minute'))`,
    [device, ph, at],
  );
  const addRelay = (batchId, at, channel, pump, action, duration) => client.query(
    `INSERT INTO relay_state_logs (device_id, mode, channel, pump, action, is_active, duration_ms, batch_id, recorded_at)
     VALUES ($1, 'MANUAL', $2, $3, $4, false, $5, $6, $7)`,
    [device, channel, pump, action, duration, batchId, at],
  );
  await addTelemetry('2026-01-01T00:00:30Z', 6);
  await addTelemetry('2026-01-01T00:00:45Z', 7);
  await addTelemetry('2026-01-01T00:10:30Z', 5);
  await addTelemetry(null, 6.2);
  await addRelay(first, '2026-01-01T00:05:10Z', 1, 'pump_a', 'OFF', 5000);
  await addRelay(first, '2026-01-01T00:05:50Z', 1, 'pump_a', 'OFF', 1000);
  await addRelay(first, '2026-01-01T00:05:20Z', 2, 'pump_b', 'BLOCKED', null);
  await addRelay(second, '2026-01-01T00:11:00Z', 2, 'pump_b', 'OFF', 1000);

  const api = await setup(t);
  api.pool.query = (text, values) => client.query(text, values);
  const download = (query) => fetch(`${api.base}/api/timeseries/export?device_id=${device}&${query}`);
  const series = async (query) => (await download(query)).json();

  const minutes = await series(`batch_id=${first}&interval=1m`);
  assert.equal(minutes.length, 10);
  assert.deepEqual(
    [minutes[0].time_wib, minutes[0].hst, minutes[0].telemetry_samples, minutes[0].ph, minutes[0].pump_a_duration_ms],
    ['2026-01-01T07:00:00+07:00', 1, 2, 6.5, 0],
  );
  assert.deepEqual(
    [minutes[5].telemetry_samples, minutes[5].ph, minutes[5].pump_a_duration_ms, minutes[5].pump_a_estimated_ml_calc, minutes[5].blocked_count],
    [0, null, 6000, 12, 1],
  );
  assert.equal(minutes.reduce((sum, row) => sum + row.telemetry_samples, 0), 2);
  assert.equal(minutes[1].ph, null, 'no forward fill');

  const [, secondHalf] = await series(`batch_id=${first}&interval=5m`);
  assert.equal(secondHalf.pump_a_duration_ms, 6000);

  const later = await series(`batch_id=${second}`);
  assert.deepEqual([later.length, later[0].ph, later[1].pump_b_duration_ms, later[1].pump_b_estimated_ml_calc, later[1].pump_a_duration_ms],
    [10, 5, 1000, null, 0]);

  const current = await series('interval=1m');
  assert.ok(current.every((row) => row.batch_id === active));
  assert.equal(current.reduce((sum, row) => sum + row.telemetry_samples, 0), 1);

  const csv = await download(`batch_id=${first}&interval=5m&format=csv`);
  assert.equal(csv.headers.get('content-disposition'), `attachment; filename="timeseries_${device}_batch-${first}_5m.csv"`);
  assert.equal((await csv.text()).split('\r\n')[0],
    'time_wib,batch_id,batch_code,hst,telemetry_samples,ph,ppm,ec,water_temp_c,water_level_cm,'
    + ['pump_a', 'pump_b', 'ph_up', 'ph_down', 'pump_water'].map((pump) => `${pump}_duration_ms,${pump}_estimated_ml_calc`).join(',')
    + ',blocked_count');
  assert.equal((await fetch(`${api.base}/api/timeseries/export?device_id=another_tower&batch_id=${first}`)).status, 404);
});

test('time series export validates parameters and reports missing data', async (t) => {
  const { base, queries, pool } = await setup(t);
  const url = `${base}/api/timeseries/export`;
  for (const query of ['', 'device_id=a%20b', 'device_id=t&interval=2m', 'device_id=t&format=xml',
    'device_id=t&batch_id=0', 'device_id=t&from=x']) {
    assert.equal((await fetch(`${url}?${query}`)).status, 400, query);
  }
  assert.equal(queries.length, 0);
  pool.query = async () => ({ rows: [] });
  let response = await fetch(`${url}?device_id=hydro_tower_01`);
  assert.equal(response.status, 404);
  assert.match((await response.json()).error, /No active batch/);
  pool.query = async () => ({ rows: new Array(200001).fill({ batch_id: '1' }) });
  assert.equal((await fetch(`${url}?device_id=hydro_tower_01`)).status, 400);
  pool.query = async () => { throw Object.assign(new Error('column does not exist'), { code: '42703' }); };
  assert.equal((await fetch(`${url}?device_id=hydro_tower_01`)).status, 503);
});

test('validates calibration revisions before opening a transaction', async (t) => {
  const { base, pool, queries } = await setup(t);
  pool.connect = async () => assert.fail('no transaction expected');
  const valid = { device_id: 'hydro_tower_01', pump: 'pump_a', ml_per_ms: 0.002 };
  for (const change of [{ pump: 'pump_c' }, { ml_per_ms: 0 }, { ml_per_ms: -1 }, { ml_per_ms: 1.5 },
    { ml_per_ms: '0.002' }, { ml_per_ms: null }, { device_id: 'a b' }, { notes: 1 }, { is_active: false }]) {
    const response = await fetch(`${base}/api/calibrations`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...valid, ...change }),
    });
    assert.equal(response.status, 400, JSON.stringify(change));
  }
  assert.equal(queries.length, 0);
});

test('validates batch requests and rolls back a failed transaction', async (t) => {
  const { base, pool } = await setup(t);
  const statements = [];
  let released = 0;
  pool.connect = async () => ({
    async query(text) {
      statements.push(text.trim().split(/\s+/)[0]);
      if (text.startsWith('INSERT')) throw new Error('disk full');
      return { rows: [], rowCount: 1 };
    },
    release() { released++; },
  });
  const start = (body) => fetch(`${base}/api/batches/start`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  for (const body of [{}, { device_id: 'hydro_tower_01' }, { device_id: 'hydro_tower_01', batch_code: '  ' },
    { device_id: 'hydro_tower_01', batch_code: 'a b' }, { device_id: 'hydro_tower_01', batch_code: 'A', name: 'x' },
    { device_id: 'hydro_tower_01', batch_code: 'A', notes: 1 }]) {
    assert.equal((await start(body)).status, 400, JSON.stringify(body));
  }
  assert.equal((await fetch(`${base}/api/batches`)).status, 400);
  assert.deepEqual(statements, []);
  t.mock.method(console, 'error', () => {});
  assert.equal((await start({ device_id: 'hydro_tower_01', batch_code: 'A' })).status, 500);
  assert.deepEqual(statements, ['BEGIN', 'SELECT', 'UPDATE', 'INSERT', 'ROLLBACK']);
  assert.equal(released, 1);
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
      document, AbortController, URLSearchParams, setTimeout, clearTimeout,
      setInterval() {}, clearInterval() {},
      fetch: async (path, options = {}) => {
        calls.push({ url: new URL(path, page), method: options.method ?? 'GET' });
        return { ok: true, status: options.method === 'POST' ? 202 : 200, json: async () => [] };
      },
    };
    runInNewContext(script, context);
    await new Promise((resolve) => setImmediate(resolve));
    await runInNewContext("sendCommand({ all_off: true }, {})", context);
    assert.deepEqual(calls.slice(0, 8).map(({ url, method }) => [method, url.pathname + url.search]), [
      ['GET', `${prefix}api/devices`],
      ['GET', `${prefix}api/devices/hydro_tower_01/telemetry?limit=1`],
      ['GET', `${prefix}api/devices/hydro_tower_01/relay-logs?limit=10`],
      ['GET', `${prefix}api/devices/hydro_tower_01/relay-runs?limit=10`],
      ['GET', `${prefix}api/batches?device_id=hydro_tower_01`],
      ['GET', `${prefix}api/calibrations?device_id=hydro_tower_01`],
      ['GET', `${prefix}api/devices/hydro_tower_01/training-events?limit=100`],
      ['POST', `${prefix}api/devices/hydro_tower_01/cmd/relay`],
    ]);
  }
});

test('returns the newest training events first', async (t) => {
  const { base, queries, pool } = await setup(t);
  const url = `${base}/api/devices/hydro_tower_01/training-events`;
  assert.equal((await fetch(`${url}?limit=100`)).status, 200);
  assert.match(queries[0].text, /FROM v_training_relay_events WHERE device_id = \$1 ORDER BY recorded_at DESC, id DESC LIMIT \$2/);
  assert.deepEqual(queries[0].values, ['hydro_tower_01', 100]);
  assert.equal((await fetch(`${url}?limit=1001`)).status, 400);
  pool.query = async () => { throw Object.assign(new Error('relation does not exist'), { code: '42P01' }); };
  assert.equal((await fetch(url)).status, 503);
});

test('dashboard displays the training dataset for the selected device and handles empty or failed requests', async () => {
  const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
  assert.match(html, /<h3>Aktivitas terakhir<\/h3>[\s\S]*id="log-body"[\s\S]*<h3>Dataset training<\/h3>[\s\S]*id="dataset-body"/);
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
      reset() {},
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
  let failDataset = false;
  let failBatches = false;
  const calls = [];
  const context = {
    document, AbortController, URLSearchParams, setTimeout, clearTimeout,
    setInterval() {}, clearInterval() {},
    Option: function (label, value) { this.value = value; },
    fetch: async (path) => {
      calls.push(path);
      if (path === './api/devices') return { ok: true, json: async () => [{ device_id: 'tower_1' }, { device_id: 'tower_2' }] };
      if (path.includes('/training-events?')) {
        if (failDataset) return { ok: false, status: 500 };
        const rows = path.includes('tower_1') ? [
          { id: '2', action: 'OFF', is_active: false, hst: 0, estimated_ml_calc: '10.000' },
          { id: '1', action: 'ON', is_active: true, hst: 0, estimated_ml_calc: null },
        ] : [];
        return { ok: true, json: async () => rows };
      }
      if (path.startsWith('./api/batches?')) {
        if (failBatches) return { ok: false, status: 500 };
        return { ok: true, json: async () => [{ batch_id: '7', batch_code: 'B-7', is_active: false }] };
      }
      return { ok: true, json: async () => [] };
    },
  };
  runInNewContext(script, context);
  await new Promise((resolve) => setImmediate(resolve));
  const body = elements.get('#dataset-body');
  const headers = [...html.split('<h3>Dataset training</h3>')[1].split('</thead>')[0].matchAll(/<th>([^<]+)<\/th>/g)]
    .map((match) => match[1]);

  const cells = body.children.map((row) => Object.fromEntries(row.children.map((cell, index) => [headers[index], cell.textContent])));
  assert.equal(body.children[0].children.length, headers.length);
  assert.deepEqual(cells.map((row) => [row.id, row.action, row.is_active, row.hst, row.estimated_ml_calc, row.boot_id]),
    [['2', 'OFF', 'false', '0', '10.000', '-'], ['1', 'ON', 'true', '0', '-', '-']]);

  selector.value = 'tower_2';
  selector.listeners.change();
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(calls.includes('./api/devices/tower_2/training-events?limit=100'));
  assert.equal(body.children[0].children[0].textContent, 'Belum ada event pompa.');
  assert.equal(body.children[0].children[0].colSpan, headers.length);

  failDataset = true;
  await runInNewContext('refresh()', context);
  assert.equal(body.children[0].children[0].textContent, 'Gagal memuat dataset: HTTP 500');

  const seriesBatch = elements.get('#series-batch');
  seriesBatch.value = '7';
  failBatches = true;
  await runInNewContext('refresh()', context);
  assert.equal(seriesBatch.value, '7', 'a failed poll keeps the selected batch');
});
