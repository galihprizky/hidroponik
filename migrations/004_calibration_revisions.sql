-- Revisi kalibrasi append-only. Jalankan setelah 001, 002, dan 003. Aman diulang.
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

ALTER TABLE pump_calibrations
  ADD COLUMN IF NOT EXISTS method TEXT,
  ADD COLUMN IF NOT EXISTS is_active BOOLEAN,
  ADD COLUMN IF NOT EXISTS effective_to TIMESTAMPTZ;

-- Baris lama: revisi yang sedang berlaku menjadi aktif, sisanya ditutup.
WITH ranked AS (
  SELECT calibration_id,
         row_number() OVER (PARTITION BY device_id, pump_key
           ORDER BY (effective_from <= NOW()) DESC, effective_from DESC, calibration_id DESC) AS position,
         lead(effective_from) OVER (PARTITION BY device_id, pump_key
           ORDER BY effective_from, calibration_id) AS next_from
    FROM pump_calibrations
)
UPDATE pump_calibrations c
   SET is_active = (r.position = 1),
       effective_to = CASE WHEN r.position > 1 THEN r.next_from END
  FROM ranked r
 WHERE r.calibration_id = c.calibration_id AND c.is_active IS NULL;

ALTER TABLE pump_calibrations
  ALTER COLUMN is_active SET DEFAULT TRUE,
  ALTER COLUMN is_active SET NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_pump_calibrations_active
  ON pump_calibrations (device_id, pump_key) WHERE is_active;

-- Hanya penutupan revisi (is_active, effective_to) yang diizinkan; nilai kalibrasi tidak pernah berubah.
CREATE OR REPLACE FUNCTION protect_pump_calibration() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF to_jsonb(NEW) - 'is_active' - 'effective_to' = to_jsonb(OLD) - 'is_active' - 'effective_to'
       AND (OLD.is_active OR NOT NEW.is_active)
       AND (OLD.effective_to IS NULL OR NEW.effective_to IS NOT DISTINCT FROM OLD.effective_to) THEN
      RETURN NEW;
    END IF;
  END IF;
  RAISE EXCEPTION 'pump_calibrations bersifat append-only; tambahkan revisi baru';
END;
$$;

DROP TRIGGER IF EXISTS trg_pump_calibrations_append_only ON pump_calibrations;
CREATE TRIGGER trg_pump_calibrations_append_only
  BEFORE UPDATE OR DELETE ON pump_calibrations
  FOR EACH ROW EXECUTE FUNCTION protect_pump_calibration();

COMMIT;
