-- Konteks dataset training untuk DB_HIDROPONIK. Aman dijalankan berulang.
BEGIN;
SET LOCAL lock_timeout = '5s';

-- View di file ini lebih lama daripada versi 003 yang memiliki kolom tambahan.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
              WHERE table_schema = current_schema() AND table_name = 'crop_batches' AND column_name = 'batch_code') THEN
    RAISE EXCEPTION '003 sudah diterapkan; 001 tidak perlu dijalankan lagi';
  END IF;
END;
$$;

CREATE TABLE IF NOT EXISTS crop_batches (
  batch_id        BIGSERIAL PRIMARY KEY,
  device_id       TEXT NOT NULL REFERENCES devices(device_id),
  crop_name       TEXT NOT NULL,
  planted_at      DATE NOT NULL,
  notes           TEXT,
  is_active       BOOLEAN NOT NULL DEFAULT TRUE,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Dua batch aktif pada satu device akan menggandakan baris kedua view di bawah.
CREATE UNIQUE INDEX IF NOT EXISTS uq_crop_batches_active_device
  ON crop_batches (device_id) WHERE is_active;

CREATE TABLE IF NOT EXISTS pump_calibrations (
  calibration_id  BIGSERIAL PRIMARY KEY,
  device_id       TEXT NOT NULL REFERENCES devices(device_id),
  pump_key        TEXT NOT NULL CHECK (pump_key IN ('pump_a', 'pump_b', 'ph_up', 'ph_down', 'pump_water')),
  ml_per_ms       NUMERIC(12,6) NOT NULL CHECK (ml_per_ms > 0),
  supply_voltage  NUMERIC(5,2),
  effective_from  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  notes           TEXT
);

CREATE TABLE IF NOT EXISTS system_annotations (
  annotation_id   BIGSERIAL PRIMARY KEY,
  device_id       TEXT NOT NULL REFERENCES devices(device_id),
  batch_id        BIGINT REFERENCES crop_batches(batch_id),
  event_type      TEXT NOT NULL,
  noted_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  description     TEXT
);

ALTER TABLE relay_state_logs
  ADD COLUMN IF NOT EXISTS batch_id BIGINT REFERENCES crop_batches(batch_id),
  ADD COLUMN IF NOT EXISTS calibration_id BIGINT REFERENCES pump_calibrations(calibration_id),
  ADD COLUMN IF NOT EXISTS hst_at_event INTEGER,
  ADD COLUMN IF NOT EXISTS water_level_at_event NUMERIC(8,2),
  ADD COLUMN IF NOT EXISTS estimated_ml NUMERIC(10,3),
  ADD COLUMN IF NOT EXISTS boot_id TEXT,
  ADD COLUMN IF NOT EXISTS seq BIGINT;

ALTER TABLE telemetry_logs
  ADD COLUMN IF NOT EXISTS batch_id BIGINT REFERENCES crop_batches(batch_id),
  ADD COLUMN IF NOT EXISTS hst_at_telemetry INTEGER,
  ADD COLUMN IF NOT EXISTS boot_id TEXT,
  ADD COLUMN IF NOT EXISTS seq BIGINT;

CREATE OR REPLACE VIEW v_training_relay_events AS
SELECT
  r.id,
  r.device_id,
  r.mode,
  COALESCE(r.batch_id, b.batch_id) AS batch_id,
  COALESCE(r.hst_at_event, (r.recorded_at::date - b.planted_at)) AS hst,
  r.channel,
  r.pump,
  r.action,
  r.is_active,
  r.source,
  r.reason,
  r.duration_ms,
  c.ml_per_ms,
  COALESCE(r.estimated_ml, r.duration_ms * c.ml_per_ms) AS estimated_ml_calc,
  COALESCE(r.water_level_at_event, r.water_level_ref) AS water_level_cm,
  r.ph_ref,
  r.ppm_ref,
  r.water_temp_ref,
  r.boot_id,
  r.seq,
  r.recorded_at
FROM relay_state_logs r
LEFT JOIN crop_batches b
  ON b.device_id = r.device_id AND b.is_active = TRUE
LEFT JOIN pump_calibrations c
  ON c.calibration_id = r.calibration_id;

-- Dipakai /relay-runs. Kolom lama tidak berubah; kolom konteks ditambahkan di akhir.
-- Konteks diambil dari event ON; kalibrasi dan estimasi mL mengutamakan event OFF.
CREATE OR REPLACE VIEW v_relay_run_history AS
WITH ordered_events AS (
  SELECT
    r.device_id, r.channel, r.pump, r.mode, r.source, r.action, r.recorded_at,
    r.ph_ref, r.ppm_ref, r.water_temp_ref, r.water_level_ref,
    r.batch_id, r.calibration_id, r.hst_at_event, r.water_level_at_event, r.estimated_ml,
    lead(r.action) OVER run AS next_action,
    lead(r.recorded_at) OVER run AS ended_at,
    lead(r.duration_ms) OVER run AS off_duration_ms,
    lead(r.ph_ref) OVER run AS ph_after,
    lead(r.ppm_ref) OVER run AS ppm_after,
    lead(r.water_temp_ref) OVER run AS water_temp_after,
    lead(r.water_level_ref) OVER run AS water_level_after,
    lead(r.calibration_id) OVER run AS off_calibration_id,
    lead(r.estimated_ml) OVER run AS off_estimated_ml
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
  COALESCE(e.batch_id, b.batch_id) AS batch_id,
  c.calibration_id,
  COALESCE(e.hst_at_event, (e.recorded_at::date - b.planted_at)) AS hst,
  c.ml_per_ms,
  COALESCE(e.off_estimated_ml, e.estimated_ml, e.run_duration_ms * c.ml_per_ms) AS estimated_ml_calc,
  COALESCE(e.water_level_at_event, e.water_level_ref) AS water_level_cm
FROM runs e
LEFT JOIN crop_batches b
  ON b.device_id = e.device_id AND b.is_active = TRUE
LEFT JOIN pump_calibrations c
  ON c.calibration_id = COALESCE(e.off_calibration_id, e.calibration_id);

COMMIT;
