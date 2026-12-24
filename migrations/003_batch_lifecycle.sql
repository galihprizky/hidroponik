-- Siklus batch dari dashboard. Jalankan setelah 001 dan 002. Aman diulang.
BEGIN;
SET LOCAL lock_timeout = '5s';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger
                  WHERE tgname = 'trg_relay_event_context' AND tgrelid = 'relay_state_logs'::regclass) THEN
    RAISE EXCEPTION 'Jalankan migrasi 001 dan 002 lebih dulu';
  END IF;
END;
$$;

ALTER TABLE crop_batches
  ADD COLUMN IF NOT EXISTS batch_code TEXT,
  ADD COLUMN IF NOT EXISTS started_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS ended_at TIMESTAMPTZ;

UPDATE crop_batches SET batch_code = 'BATCH-' || batch_id WHERE batch_code IS NULL;
UPDATE crop_batches SET started_at = created_at WHERE started_at IS NULL;

ALTER TABLE crop_batches
  ALTER COLUMN started_at SET DEFAULT NOW(),
  ALTER COLUMN started_at SET NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_crop_batches_device_code
  ON crop_batches (device_id, batch_code);

-- Kedua view hanya memakai batch_id yang tersimpan saat event masuk. Fallback ke batch
-- aktif (dari 001) akan memindahkan event di luar batch ke batch berikutnya.
-- Kolom baru ditambahkan di akhir; HST dihitung dengan tanggal WIB.
CREATE OR REPLACE VIEW v_training_relay_events AS
SELECT
  r.id,
  r.device_id,
  r.mode,
  r.batch_id,
  COALESCE(r.hst_at_event, CASE WHEN b.batch_id IS NOT NULL
    THEN GREATEST((r.recorded_at AT TIME ZONE 'Asia/Jakarta')::date - b.planted_at, 0) END) AS hst,
  r.channel,
  r.pump,
  r.action,
  r.is_active,
  r.source,
  r.reason,
  r.duration_ms,
  c.ml_per_ms,
  CASE WHEN upper(r.action) = 'OFF'
    THEN COALESCE(r.estimated_ml, r.duration_ms * c.ml_per_ms) END AS estimated_ml_calc,
  COALESCE(r.water_level_at_event, r.water_level_ref) AS water_level_cm,
  r.ph_ref,
  r.ppm_ref,
  r.water_temp_ref,
  r.boot_id,
  r.seq,
  r.recorded_at,
  r.calibration_id
FROM relay_state_logs r
LEFT JOIN crop_batches b
  ON b.batch_id = r.batch_id
LEFT JOIN pump_calibrations c
  ON c.calibration_id = r.calibration_id;

-- reason, boot_id, dan seq berasal dari event OFF; start_reason dan start_seq dari event ON.
CREATE OR REPLACE VIEW v_relay_run_history AS
WITH ordered_events AS (
  SELECT
    r.device_id, r.channel, r.pump, r.mode, r.source, r.action, r.recorded_at,
    r.ph_ref, r.ppm_ref, r.water_temp_ref, r.water_level_ref,
    r.batch_id, r.calibration_id, r.hst_at_event, r.water_level_at_event, r.estimated_ml,
    r.reason, r.boot_id, r.seq,
    lead(r.action) OVER run AS next_action,
    lead(r.recorded_at) OVER run AS ended_at,
    lead(r.duration_ms) OVER run AS off_duration_ms,
    lead(r.ph_ref) OVER run AS ph_after,
    lead(r.ppm_ref) OVER run AS ppm_after,
    lead(r.water_temp_ref) OVER run AS water_temp_after,
    lead(r.water_level_ref) OVER run AS water_level_after,
    lead(r.calibration_id) OVER run AS off_calibration_id,
    lead(r.estimated_ml) OVER run AS off_estimated_ml,
    lead(r.reason) OVER run AS off_reason,
    lead(r.boot_id) OVER run AS off_boot_id,
    lead(r.seq) OVER run AS off_seq
  FROM relay_state_logs r
  WHERE r.action IN ('ON', 'OFF')
  WINDOW run AS (PARTITION BY r.device_id, r.pump ORDER BY r.recorded_at, r.id)
), runs AS (
  SELECT e.*,
    COALESCE(e.off_duration_ms::numeric, EXTRACT(epoch FROM (e.ended_at - e.recorded_at)) * 1000)::bigint AS run_duration_ms
  FROM ordered_events e
  WHERE e.action = 'ON' AND e.next_action = 'OFF'
)
SELECT
  e.device_id,
  e.channel,
  e.pump,
  e.mode,
  e.source,
  e.recorded_at AS started_at,
  e.ended_at,
  e.run_duration_ms AS duration_ms,
  e.ph_ref AS ph_before,
  e.ph_after,
  e.ph_after - e.ph_ref AS delta_ph,
  e.ppm_ref AS ppm_before,
  e.ppm_after,
  e.ppm_after - e.ppm_ref AS delta_ppm,
  e.water_temp_ref AS water_temp_before,
  e.water_temp_after,
  e.water_temp_after - e.water_temp_ref AS delta_water_temp_c,
  e.water_level_ref AS water_level_before,
  e.water_level_after,
  e.water_level_after - e.water_level_ref AS delta_water_level_cm,
  e.batch_id,
  c.calibration_id,
  COALESCE(e.hst_at_event, CASE WHEN b.batch_id IS NOT NULL
    THEN GREATEST((e.recorded_at AT TIME ZONE 'Asia/Jakarta')::date - b.planted_at, 0) END) AS hst,
  c.ml_per_ms,
  COALESCE(e.off_estimated_ml, e.estimated_ml, e.run_duration_ms * c.ml_per_ms) AS estimated_ml_calc,
  COALESCE(e.water_level_at_event, e.water_level_ref) AS water_level_cm,
  e.off_reason AS reason,
  e.off_boot_id AS boot_id,
  e.off_seq AS seq,
  e.reason AS start_reason,
  e.seq AS start_seq
FROM runs e
LEFT JOIN crop_batches b
  ON b.batch_id = e.batch_id
LEFT JOIN pump_calibrations c
  ON c.calibration_id = COALESCE(e.off_calibration_id, e.calibration_id);

COMMIT;
