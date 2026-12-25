import { Router } from 'express';
import { createBatchController } from '../controllers/batches.js';
import { createCalibrationController } from '../controllers/calibrations.js';
import { createDeviceController, validateDeviceId } from '../controllers/devices.js';
import { createTimeseriesController } from '../controllers/timeseries.js';

export function createRoutes(pool, mqttClient) {
  const router = Router();
  const controller = createDeviceController(pool, mqttClient);
  const batches = createBatchController(pool);
  const handle = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
  router.get('/api/batches', handle(batches.list));
  router.post('/api/batches/start', handle(batches.start));
  router.post('/api/batches/:id/end', handle(batches.end));
  const calibrations = createCalibrationController(pool);
  router.get('/api/calibrations', handle(calibrations.list));
  router.post('/api/calibrations', handle(calibrations.create));
  router.get('/health', handle(controller.health));
  router.get('/api/devices', handle(controller.devices));
  router.get('/api/export/training-relay-events', handle(controller.exportTrainingEvents));
  router.get('/api/timeseries/export', handle(createTimeseriesController(pool).export));
  router.use('/api/devices/:deviceId', validateDeviceId);
  router.get('/api/devices/:deviceId/telemetry', handle(controller.telemetry));
  router.get('/api/devices/:deviceId/relay-logs', handle(controller.relayLogs));
  router.get('/api/devices/:deviceId/relay-runs', handle(controller.relayRuns));
  router.get('/api/devices/:deviceId/training-events', handle(controller.trainingEvents));
  router.post('/api/devices/:deviceId/cmd/relay', handle(controller.relayCommand));
  return router;
}
