import { actions, command, deviceIdPattern, InputError, pumps } from '../validation.js';

function queryOptions(query, allowed) {
  for (const [key, value] of Object.entries(query)) {
    if (!allowed.includes(key) || typeof value !== 'string') throw new InputError(`Invalid query parameter: ${key}`);
  }
  const limit = query.limit ?? '100';
  if (!/^[1-9]\d*$/.test(limit) || Number(limit) > 1000) throw new InputError('limit must be an integer between 1 and 1000');
  if (query.pump !== undefined && !pumps.includes(query.pump)) throw new InputError('Invalid pump');
  if (query.action !== undefined && !actions.includes(query.action)) throw new InputError('Invalid action');
  checkTimeRange(query);
  return { ...query, limit: Number(limit) };
}

function checkTimeRange(query) {
  for (const key of ['from', 'to']) {
    if (query[key] !== undefined && (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(query[key]) || !Number.isFinite(Date.parse(query[key])))) {
      throw new InputError(`${key} must be an ISO 8601 timestamp with timezone`);
    }
  }
  if (query.from && query.to && Date.parse(query.from) > Date.parse(query.to)) throw new InputError('from must be earlier than or equal to to');
}

const exportRowLimit = 100000;

function exportOptions(query) {
  for (const [key, value] of Object.entries(query)) {
    if (!['format', 'device_id', 'batch_id', 'from', 'to'].includes(key) || typeof value !== 'string') {
      throw new InputError(`Invalid query parameter: ${key}`);
    }
  }
  const format = query.format ?? 'json';
  if (format !== 'json' && format !== 'csv') throw new InputError('format must be json or csv');
  if (query.device_id !== undefined && !deviceIdPattern.test(query.device_id)) throw new InputError('Invalid device_id');
  if (query.batch_id !== undefined && !/^[1-9]\d{0,17}$/.test(query.batch_id)) {
    throw new InputError('batch_id must be a positive integer');
  }
  checkTimeRange(query);
  return { ...query, format };
}

function csvCell(value) {
  if (value === null || value === undefined) return '';
  let text = value instanceof Date ? value.toISOString() : String(value);
  // Stop spreadsheet programs from evaluating device-supplied text as a formula.
  if (/^[=+\-@\t\r]/.test(text) && !Number.isFinite(Number(text))) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

function filterQuery(table, deviceId, options, orderColumn) {
  const values = [deviceId];
  const conditions = ['device_id = $1'];
  for (const [key, column, operator] of [
    ['pump', 'pump', '='], ['action', 'action', '='], ['from', 'recorded_at', '>='], ['to', 'recorded_at', '<='],
  ]) {
    if (options[key] !== undefined) {
      values.push(options[key]);
      conditions.push(`${column} ${operator} $${values.length}`);
    }
  }
  values.push(options.limit);
  return {
    text: `SELECT * FROM ${table} WHERE ${conditions.join(' AND ')} ORDER BY ${orderColumn} DESC LIMIT $${values.length}`,
    values,
  };
}

export function createDeviceController(pool, mqttClient) {
  return {
    async health(req, res) {
      let database = 'connected';
      try {
        await pool.query('SELECT 1');
      } catch (error) {
        database = 'disconnected';
        console.error('[PostgreSQL] Health check failed:', error.message);
      }
      const mqtt = mqttClient.connected ? 'connected' : 'disconnected';
      const healthy = database === 'connected' && mqtt === 'connected';
      res.status(healthy ? 200 : 503).json({ status: healthy ? 'ok' : 'unavailable', database, mqtt });
    },
    async devices(req, res) {
      const result = await pool.query('SELECT id, device_id, name, tank_height_cm, is_online, last_seen_at, created_at FROM devices ORDER BY device_id');
      res.json(result.rows);
    },
    async telemetry(req, res) {
      const options = queryOptions(req.query, ['limit', 'from', 'to']);
      const result = await pool.query(filterQuery('telemetry_logs', req.params.deviceId, options, 'recorded_at'));
      res.json(result.rows);
    },
    async relayLogs(req, res) {
      const options = queryOptions(req.query, ['limit', 'pump', 'action', 'from', 'to']);
      const result = await pool.query(filterQuery('relay_state_logs', req.params.deviceId, options, 'recorded_at'));
      res.json(result.rows);
    },
    async relayRuns(req, res) {
      const options = queryOptions(req.query, ['limit', 'pump']);
      const result = await pool.query(filterQuery('v_relay_run_history', req.params.deviceId, options, 'started_at'));
      res.json(result.rows);
    },
    async trainingEvents(req, res) {
      const options = queryOptions(req.query, ['limit']);
      try {
        const result = await pool.query(filterQuery('v_training_relay_events', req.params.deviceId, options, 'recorded_at DESC, id'));
        res.json(result.rows);
      } catch (error) {
        if (error.code !== '42P01') throw error;
        res.status(503).json({ error: 'Training view is missing; run migrations/001_training_context.sql' });
      }
    },
    async exportTrainingEvents(req, res) {
      const options = exportOptions(req.query);
      const values = [];
      const conditions = [];
      for (const [key, column, operator] of [
        ['device_id', 'device_id', '='], ['batch_id', 'batch_id', '='], ['from', 'recorded_at', '>='], ['to', 'recorded_at', '<='],
      ]) {
        if (options[key] !== undefined) {
          values.push(options[key]);
          conditions.push(`${column} ${operator} $${values.length}`);
        }
      }
      // One extra row detects oversized exports so a dataset is never silently truncated.
      values.push(exportRowLimit + 1);
      const where = conditions.length ? ` WHERE ${conditions.join(' AND ')}` : '';
      let result;
      try {
        result = await pool.query({
          text: `SELECT * FROM v_training_relay_events${where} ORDER BY recorded_at, id LIMIT $${values.length}`,
          values,
        });
      } catch (error) {
        if (error.code !== '42P01') throw error;
        return res.status(503).json({ error: 'Training view is missing; run migrations/001_training_context.sql' });
      }
      if (result.rows.length > exportRowLimit) {
        throw new InputError(`Export exceeds ${exportRowLimit} rows; narrow the filters`);
      }
      res.attachment(`training_relay_events.${options.format}`);
      if (options.format === 'json') return res.json(result.rows);
      const columns = result.fields.map((field) => field.name);
      const lines = [columns, ...result.rows.map((row) => columns.map((column) => row[column]))]
        .map((cells) => cells.map(csvCell).join(','));
      res.send(`${lines.join('\r\n')}\r\n`);
    },
    async relayCommand(req, res) {
      const data = command(req.body);
      const result = await pool.query('SELECT 1 FROM devices WHERE device_id = $1', [req.params.deviceId]);
      if (result.rowCount !== 1) return res.status(404).json({ error: 'Device not found' });
      if (!mqttClient.connected) return res.status(503).json({ error: 'MQTT broker is not connected' });
      await new Promise((resolve, reject) => {
        mqttClient.publish(`hydroponic/${req.params.deviceId}/cmd/relay`, JSON.stringify(data), { qos: 0, retain: false }, (error) => {
          if (error) reject(error);
          else resolve();
        });
      });
      res.status(202).json({ status: 'published' });
    },
  };
}

export function validateDeviceId(req, res, next) {
  if (!deviceIdPattern.test(req.params.deviceId)) return next(new InputError('Invalid deviceId'));
  next();
}
