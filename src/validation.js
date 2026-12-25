export const pumps = ['pump_a', 'pump_b', 'ph_up', 'ph_down', 'pump_water'];
export const actions = ['ON', 'OFF', 'BLOCKED'];
export const deviceIdPattern = /^[A-Za-z0-9_-]{1,128}$/;

export class InputError extends Error {
  constructor(message) {
    super(message);
    this.name = 'InputError';
  }
}

export function object(value, name) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new InputError(`${name} must be an object`);
  }
  return value;
}

export function sensor(value, name) {
  if (value == null || value === -1 || value === 'NaN') return null;
  if (typeof value !== 'number') throw new InputError(`${name} must be a number or null`);
  return Number.isFinite(value) ? value : null;
}

export function optionalText(value, name) {
  if (value == null) return null;
  if (typeof value !== 'string' || value.length > 255) {
    throw new InputError(`${name} must be a string of at most 255 characters`);
  }
  return value;
}

export function unsignedInteger(value, name) {
  if (!Number.isInteger(value) || value < 0 || value > 4294967295) {
    throw new InputError(`${name} must be an integer between 0 and 4294967295`);
  }
  return value;
}

export function optionalUnsignedInteger(value, name) {
  if (value == null || value === 'NaN' || (typeof value === 'number' && !Number.isFinite(value))) return null;
  return unsignedInteger(value, name);
}

export function relayIdentity(channel, pump) {
  if (!Number.isInteger(channel) || channel < 1 || channel > pumps.length || pumps[channel - 1] !== pump) {
    throw new InputError('channel and pump must identify the same relay');
  }
}

export function batchStart(body) {
  object(body, 'body');
  if (Object.keys(body).some((key) => !['device_id', 'batch_code', 'notes'].includes(key))) {
    throw new InputError('Unknown batch field');
  }
  if (typeof body.device_id !== 'string' || !deviceIdPattern.test(body.device_id)) throw new InputError('Invalid device_id');
  const code = typeof body.batch_code === 'string' ? body.batch_code.trim() : '';
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(code)) {
    throw new InputError('batch_code must be 1-64 letters, digits, "_", ".", or "-", starting with a letter or digit');
  }
  return { device_id: body.device_id, batch_code: code, notes: optionalText(body.notes, 'notes')?.trim() || null };
}

export function deviceQuery(query) {
  const { device_id: deviceId, ...rest } = query;
  if (Object.keys(rest).length || typeof deviceId !== 'string' || !deviceIdPattern.test(deviceId)) {
    throw new InputError('Provide exactly one valid device_id query parameter');
  }
  return deviceId;
}

export function calibrationRevision(body) {
  object(body, 'body');
  if (Object.keys(body).some((key) => !['device_id', 'pump', 'ml_per_ms', 'method', 'notes'].includes(key))) {
    throw new InputError('Unknown calibration field');
  }
  if (typeof body.device_id !== 'string' || !deviceIdPattern.test(body.device_id)) throw new InputError('Invalid device_id');
  if (!pumps.includes(body.pump)) throw new InputError('Invalid pump');
  // The column is NUMERIC(12,6); 1 mL/ms (60 L/min) is far above any pump on this tower.
  if (typeof body.ml_per_ms !== 'number' || !(body.ml_per_ms >= 0.000001 && body.ml_per_ms <= 1)) {
    throw new InputError('ml_per_ms must be a number between 0.000001 and 1');
  }
  return {
    device_id: body.device_id,
    pump: body.pump,
    ml_per_ms: body.ml_per_ms,
    method: optionalText(body.method, 'method')?.trim() || null,
    notes: optionalText(body.notes, 'notes')?.trim() || null,
  };
}

export const intervalSeconds = { '1m': 60, '5m': 300 };

export function timeseriesQuery(query) {
  for (const [key, value] of Object.entries(query)) {
    if (!['device_id', 'batch_id', 'interval', 'format'].includes(key) || typeof value !== 'string') {
      throw new InputError(`Invalid query parameter: ${key}`);
    }
  }
  const { device_id: deviceId, batch_id: batchId, interval = '1m', format = 'json' } = query;
  if (deviceId === undefined || !deviceIdPattern.test(deviceId)) throw new InputError('A valid device_id is required');
  if (batchId !== undefined && !/^[1-9]\d{0,17}$/.test(batchId)) throw new InputError('batch_id must be a positive integer');
  if (!Object.hasOwn(intervalSeconds, interval)) throw new InputError('interval must be 1m or 5m');
  if (format !== 'json' && format !== 'csv') throw new InputError('format must be json or csv');
  return { deviceId, batchId, interval, format };
}

export function command(body) {
  object(body, 'body');
  const allowed = ['all_off', 'pump', 'channel', 'state', 'duration_ms', 'source'];
  if (Object.keys(body).some((key) => !allowed.includes(key))) throw new InputError('Unknown command field');
  // relay_state_logs.source is VARCHAR(32).
  if ('source' in body && (typeof body.source !== 'string' || !/^[A-Z][A-Z0-9_]{0,31}$/.test(body.source))) {
    throw new InputError('source must be 1-32 uppercase letters, digits, or underscores, starting with a letter');
  }
  if (body.all_off === true) {
    if (Object.keys(body).some((key) => key !== 'all_off' && key !== 'source')) {
      throw new InputError('all_off can only be combined with source');
    }
    return body;
  }
  if ('all_off' in body) throw new InputError('all_off must be true when provided');
  const hasPump = 'pump' in body;
  const hasChannel = 'channel' in body;
  if (hasPump === hasChannel) throw new InputError('Provide exactly one of pump or channel');
  if (hasPump && !pumps.includes(body.pump)) throw new InputError('Invalid pump');
  if (hasChannel && (!Number.isInteger(body.channel) || body.channel < 1 || body.channel > 5)) {
    throw new InputError('channel must be an integer between 1 and 5');
  }
  if (typeof body.state !== 'boolean') throw new InputError('state must be a boolean');
  if ('duration_ms' in body) {
    if (!body.state) throw new InputError('duration_ms is only valid when state is true');
    if ((typeof body.duration_ms !== 'number' && typeof body.duration_ms !== 'string')
      || (typeof body.duration_ms === 'string' && !body.duration_ms.trim())) {
      throw new InputError('duration_ms must be an integer between 0 and 4294967295');
    }
    return { ...body, duration_ms: unsignedInteger(Number(body.duration_ms), 'duration_ms') };
  }
  return body;
}
