import { sendDataset } from '../export.js';
import { InputError, intervalSeconds, pumps, timeseriesQuery } from '../validation.js';

// About 138 days at 1m, or 694 days at 5m.
const rowLimit = 200000;

const bucket = (column) => `to_timestamp(floor(extract(epoch FROM ${column}) / $2::integer) * $2::integer)`;

// A sum is 0 without any OFF event, and NULL (unknown) if any event lacks the value.
const pumpAggregates = pumps.flatMap((pump) => ['duration_ms', 'estimated_ml_calc'].map((field) => {
  const filter = `FILTER (WHERE r.pump = '${pump}' AND r.action = 'OFF')`;
  return `CASE WHEN count(*) ${filter} = count(r.${field}) ${filter}
    THEN COALESCE(sum(r.${field}) ${filter}, 0)::float8 END AS ${pump}_${field}`;
}));
const pumpColumns = pumps.flatMap((pump) => ['duration_ms', 'estimated_ml_calc']
  .map((field) => `CASE WHEN r.bucket IS NULL THEN 0 ELSE r.${pump}_${field} END AS ${pump}_${field}`));
const sensors = ['ph', 'ppm', 'ec', 'water_temp_c', 'water_level_cm'];

// One row per interval of the batch. Telemetry is matched by the batch time window and
// relay events by their stored batch_id; nothing is forward-filled.
const seriesQuery = `
WITH batch AS (
  SELECT b.batch_id, b.batch_code, b.device_id, b.planted_at, b.started_at,
         COALESCE(b.ended_at,
           (SELECT min(n.started_at) FROM crop_batches n WHERE n.device_id = b.device_id AND n.started_at > b.started_at),
           NOW()) AS ended_at
    FROM crop_batches b WHERE b.batch_id = $1
), telemetry AS (
  SELECT ${bucket('t.recorded_at')} AS bucket, count(*)::integer AS samples,
         ${sensors.map((field) => `round(avg(t.${field}), 3)::float8 AS ${field}`).join(', ')}
    FROM telemetry_logs t
    JOIN batch b ON t.device_id = b.device_id AND t.recorded_at >= b.started_at AND t.recorded_at < b.ended_at
   GROUP BY 1
), relay AS (
  SELECT ${bucket('r.recorded_at')} AS bucket,
         ${pumpAggregates.join(', ')},
         count(*) FILTER (WHERE r.action = 'BLOCKED')::integer AS blocked_count
    FROM v_training_relay_events r
    JOIN batch b ON r.batch_id = b.batch_id AND r.device_id = b.device_id
   WHERE r.action IN ('OFF', 'BLOCKED')
   GROUP BY 1
), grid AS (
  -- Also covers any relay event outside the window, so no dose is dropped.
  SELECT to_timestamp(n * $2::integer) AS bucket
    FROM batch b,
         generate_series(
           floor(extract(epoch FROM LEAST(b.started_at, (SELECT min(bucket) FROM relay))) / $2::integer)::bigint,
           floor(extract(epoch FROM GREATEST(b.ended_at - INTERVAL '1 microsecond', (SELECT max(bucket) FROM relay))) / $2::integer)::bigint
         ) AS n
   LIMIT $3
)
SELECT to_char(g.bucket AT TIME ZONE 'Asia/Jakarta', 'YYYY-MM-DD"T"HH24:MI:SS"+07:00"') AS time_wib,
       b.batch_id, b.batch_code,
       GREATEST((g.bucket AT TIME ZONE 'Asia/Jakarta')::date - b.planted_at, 0) AS hst,
       COALESCE(t.samples, 0) AS telemetry_samples,
       ${sensors.map((field) => `t.${field}`).join(', ')},
       ${pumpColumns.join(', ')},
       COALESCE(r.blocked_count, 0) AS blocked_count
  FROM grid g
 CROSS JOIN batch b
  LEFT JOIN telemetry t ON t.bucket = g.bucket
  LEFT JOIN relay r ON r.bucket = g.bucket
 ORDER BY g.bucket`;

export function createTimeseriesController(pool) {
  return {
    async export(req, res) {
      const { deviceId, batchId, interval, format } = timeseriesQuery(req.query);
      let result;
      let id;
      try {
        const batch = await pool.query(
          `SELECT batch_id FROM crop_batches WHERE device_id = $1 AND ${batchId ? 'batch_id = $2' : 'is_active'}`,
          batchId ? [deviceId, batchId] : [deviceId],
        );
        if (!batch.rows[0]) {
          return res.status(404).json({ error: batchId ? 'Batch not found for this device' : 'No active batch; pass batch_id' });
        }
        id = batch.rows[0].batch_id;
        result = await pool.query(seriesQuery, [id, intervalSeconds[interval], rowLimit + 1]);
      } catch (error) {
        if (error.code !== '42P01' && error.code !== '42703') throw error;
        return res.status(503).json({ error: 'Batch schema is missing; run migrations 001 to 003' });
      }
      if (result.rows.length > rowLimit) throw new InputError(`Export exceeds ${rowLimit} rows; use interval=5m`);
      sendDataset(res, `timeseries_${deviceId}_batch-${id}_${interval}`, format, result);
    },
  };
}
