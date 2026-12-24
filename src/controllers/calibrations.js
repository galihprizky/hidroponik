import { lockDevice, transaction } from '../db/transaction.js';
import { calibrationRevision, deviceQuery, pumps } from '../validation.js';

const columns = 'calibration_id, device_id, pump_key AS pump, ml_per_ms, method, notes, is_active, effective_from, effective_to';

async function guard(res, work) {
  try {
    await work();
  } catch (error) {
    if (error.code === '23505' && error.constraint === 'uq_pump_calibrations_active') {
      return res.status(409).json({ error: 'Another calibration revision was saved at the same time; retry' });
    }
    if (error.code === '42P01' || error.code === '42703') {
      return res.status(503).json({ error: 'Calibration schema is missing; run migrations 001 to 004' });
    }
    throw error;
  }
}

export function createCalibrationController(pool) {
  return {
    async list(req, res) {
      const deviceId = deviceQuery(req.query);
      await guard(res, async () => {
        const result = await pool.query(
          `SELECT ${columns} FROM pump_calibrations WHERE device_id = $1
           ORDER BY effective_from DESC, calibration_id DESC`,
          [deviceId],
        );
        res.json(pumps.map((pump, index) => {
          const history = result.rows.filter((row) => row.pump === pump);
          return { pump, channel: index + 1, active: history.find((row) => row.is_active) ?? null, history };
        }));
      });
    },
    // Revisions are only ever appended: earlier events keep pointing at the row they were measured with.
    async create(req, res) {
      const data = calibrationRevision(req.body);
      await guard(res, async () => {
        const outcome = await transaction(pool, async (client) => {
          if (!await lockDevice(client, data.device_id)) return null;
          // Read after the lock, so concurrent revisions get effective_from values in commit order.
          const { at } = (await client.query('SELECT clock_timestamp()::text AS at')).rows[0];
          const previous = await client.query(
            `UPDATE pump_calibrations SET is_active = FALSE, effective_to = $3::timestamptz
             WHERE device_id = $1 AND pump_key = $2 AND is_active RETURNING ${columns}`,
            [data.device_id, data.pump, at],
          );
          const result = await client.query(
            `INSERT INTO pump_calibrations (device_id, pump_key, ml_per_ms, method, notes, is_active, effective_from)
             VALUES ($1, $2, $3, $4, $5, TRUE, $6::timestamptz) RETURNING ${columns}`,
            [data.device_id, data.pump, data.ml_per_ms, data.method, data.notes, at],
          );
          return { calibration: result.rows[0], previous: previous.rows[0] ?? null };
        });
        if (!outcome) return res.status(404).json({ error: 'Device not found' });
        res.status(201).json(outcome);
      });
    },
  };
}
