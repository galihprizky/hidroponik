import { lockDevice, transaction } from '../db/transaction.js';
import { batchStart, deviceQuery, InputError, object } from '../validation.js';

const columns = 'batch_id, device_id, batch_code, crop_name, planted_at::text AS planted_at, started_at, ended_at, is_active, notes';

async function closeActiveBatch(client, deviceId, reason) {
  const result = await client.query(
    `UPDATE crop_batches SET is_active = FALSE, ended_at = NOW()
     WHERE device_id = $1 AND is_active RETURNING ${columns}`,
    [deviceId],
  );
  const batch = result.rows[0];
  if (!batch) return null;
  const table = await client.query("SELECT to_regclass('system_annotations') IS NOT NULL AS present");
  if (table.rows[0].present) {
    await client.query(
      `INSERT INTO system_annotations (device_id, batch_id, event_type, description)
       VALUES ($1, $2, 'BATCH_END', $3)`,
      [deviceId, batch.batch_id, `Cut-off dataset batch ${batch.batch_code}: ${reason}`],
    );
  }
  return batch;
}

async function pumpSummary(client, batchId) {
  const result = await client.query(
    `SELECT pump, count(*)::int AS runs, sum(duration_ms) AS duration_ms, sum(estimated_ml) AS estimated_ml
     FROM relay_state_logs WHERE batch_id = $1 AND action = 'OFF' GROUP BY pump ORDER BY pump`,
    [batchId],
  );
  return result.rows;
}

async function guard(res, work) {
  try {
    await work();
  } catch (error) {
    if (error.code === '23505' && error.constraint === 'uq_crop_batches_device_code') {
      return res.status(409).json({ error: 'batch_code already exists for this device' });
    }
    if (error.code === '42P01' || error.code === '42703') {
      return res.status(503).json({ error: 'Batch schema is missing; run migrations 001, 002, and 003' });
    }
    throw error;
  }
}

export function createBatchController(pool) {
  return {
    async list(req, res) {
      const deviceId = deviceQuery(req.query);
      await guard(res, async () => {
        const result = await pool.query(
          `SELECT ${columns} FROM crop_batches WHERE device_id = $1
           ORDER BY is_active DESC, started_at DESC, batch_id DESC`,
          [deviceId],
        );
        res.json(result.rows);
      });
    },
    async start(req, res) {
      const data = batchStart(req.body);
      await guard(res, async () => {
        const outcome = await transaction(pool, async (client) => {
          if (!await lockDevice(client, data.device_id)) return null;
          const ended = await closeActiveBatch(client, data.device_id, `digantikan batch ${data.batch_code}`);
          const result = await client.query(
            `INSERT INTO crop_batches (device_id, batch_code, crop_name, planted_at, notes, is_active)
             VALUES ($1::text, $2::text, $2::text, (NOW() AT TIME ZONE 'Asia/Jakarta')::date, $3::text, TRUE)
             RETURNING ${columns}`,
            [data.device_id, data.batch_code, data.notes],
          );
          return { batch: result.rows[0], ended };
        });
        if (!outcome) return res.status(404).json({ error: 'Device not found' });
        res.status(201).json(outcome);
      });
    },
    async end(req, res) {
      const { id } = req.params;
      if (!/^[1-9]\d{0,17}$/.test(id)) throw new InputError('batch id must be a positive integer');
      // A JSON content type keeps cross-site HTML forms from ending a batch.
      if (!req.is('application/json')) throw new InputError('Content-Type must be application/json');
      if (Object.keys(object(req.body, 'body')).length) throw new InputError('body must be an empty object');
      await guard(res, async () => {
        const outcome = await transaction(pool, async (client) => {
          const found = await client.query('SELECT device_id FROM crop_batches WHERE batch_id = $1', [id]);
          if (!found.rows[0]) return { status: 404, error: 'Batch not found' };
          const deviceId = found.rows[0].device_id;
          await lockDevice(client, deviceId);
          const active = await client.query('SELECT batch_id FROM crop_batches WHERE device_id = $1 AND is_active', [deviceId]);
          if (!active.rows[0]) return { status: 409, error: 'There is no active batch for this device' };
          if (String(active.rows[0].batch_id) !== id) {
            return { status: 409, error: `Batch ${id} is not active; the active batch is ${active.rows[0].batch_id}` };
          }
          const batch = await closeActiveBatch(client, deviceId, 'diakhiri operator');
          return { batch, summary: await pumpSummary(client, id) };
        });
        if (outcome.error) return res.status(outcome.status).json({ error: outcome.error });
        res.json(outcome);
      });
    },
  };
}
