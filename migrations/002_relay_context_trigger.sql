-- Konteks otomatis relay_state_logs dan fallback devices.name. Jalankan setelah 001. Aman diulang.
BEGIN;
SET LOCAL lock_timeout = '5s';

-- Batalkan bila 001 belum diterapkan; tanpa ini setiap INSERT log relay akan error.
SELECT batch_id, calibration_id, hst_at_event, water_level_at_event, estimated_ml FROM relay_state_logs LIMIT 0;
SELECT batch_id, planted_at, is_active FROM crop_batches LIMIT 0;
SELECT calibration_id, ml_per_ms, effective_from FROM pump_calibrations LIMIT 0;

CREATE OR REPLACE FUNCTION fill_relay_event_context() RETURNS trigger
LANGUAGE plpgsql
SET timezone = 'Asia/Jakarta' -- tanggal HST mengikuti WIB, apa pun timezone server
AS $$
DECLARE
  dose NUMERIC;
BEGIN
  IF NEW.batch_id IS NULL THEN
    SELECT batch_id INTO NEW.batch_id FROM crop_batches
     WHERE device_id = NEW.device_id AND is_active;
  END IF;

  IF NEW.hst_at_event IS NULL THEN
    SELECT GREATEST(NEW.recorded_at::date - planted_at, 0) INTO NEW.hst_at_event
      FROM crop_batches WHERE batch_id = NEW.batch_id;
  END IF;

  -- Kalibrasi yang sudah berlaku didahulukan; jika belum ada, pakai yang terbaru.
  IF NEW.calibration_id IS NULL THEN
    SELECT calibration_id INTO NEW.calibration_id FROM pump_calibrations
     WHERE device_id = NEW.device_id AND pump_key = NEW.pump
     ORDER BY (effective_from <= NEW.recorded_at) DESC, effective_from DESC, calibration_id DESC
     LIMIT 1;
  END IF;

  NEW.water_level_at_event := COALESCE(NEW.water_level_at_event, NEW.water_level_ref);

  IF NEW.estimated_ml IS NULL AND upper(NEW.action) = 'OFF' AND NEW.duration_ms IS NOT NULL THEN
    SELECT ROUND(NEW.duration_ms * ml_per_ms, 3) INTO dose
      FROM pump_calibrations WHERE calibration_id = NEW.calibration_id;
    -- Hasil di luar NUMERIC(10,3) dibiarkan NULL agar event tetap tersimpan.
    IF dose < 10000000 THEN
      NEW.estimated_ml := dose;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_relay_event_context ON relay_state_logs;
CREATE TRIGGER trg_relay_event_context
  BEFORE INSERT ON relay_state_logs
  FOR EACH ROW EXECUTE FUNCTION fill_relay_event_context();

-- ingest.js meng-upsert devices tanpa name (NOT NULL). Nama yang sudah ada tidak berubah
-- karena ON CONFLICT hanya memperbarui status.
CREATE OR REPLACE FUNCTION fill_device_name() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.name := COALESCE(NEW.name, NEW.device_id);
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_devices_default_name ON devices;
CREATE TRIGGER trg_devices_default_name
  BEFORE INSERT ON devices
  FOR EACH ROW EXECUTE FUNCTION fill_device_name();

COMMIT;
