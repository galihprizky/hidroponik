'use strict';

const pumps = [
  { key: 'pump_a', name: 'Pompa Nutrisi A', channel: 1 },
  { key: 'pump_b', name: 'Pompa Nutrisi B', channel: 2 },
  { key: 'ph_up', name: 'Pompa pH Up', channel: 3 },
  { key: 'ph_down', name: 'Pompa pH Down', channel: 4 },
  { key: 'pump_water', name: 'Pompa Air', channel: 5 },
];
const deviceSelect = document.querySelector('#device-select');
const deviceStatus = document.querySelector('#device-status');
const lastSeen = document.querySelector('#last-seen');
const telemetryTime = document.querySelector('#telemetry-time');
const logBody = document.querySelector('#log-body');
const datasetBody = document.querySelector('#dataset-body');
// Same names as the CSV/JSON export, with recorded_at moved first.
const datasetColumns = [
  'recorded_at', 'id', 'device_id', 'mode', 'batch_id', 'hst', 'channel', 'pump', 'action', 'is_active', 'source',
  'reason', 'duration_ms', 'ml_per_ms', 'estimated_ml_calc', 'water_level_cm', 'ph_ref', 'ppm_ref', 'water_temp_ref',
  'boot_id', 'seq', 'calibration_id',
];
const feedback = document.querySelector('#command-feedback');
const apiStatus = document.querySelector('#api-status');
const apiDot = document.querySelector('#api-dot');
const pollStatus = document.querySelector('#poll-status');
const pollDot = document.querySelector('#poll-dot');
const togglePolling = document.querySelector('#toggle-polling');
const pumpGrid = document.querySelector('#pump-grid');
const runBody = document.querySelector('#run-body');
const batchBadge = document.querySelector('#batch-badge');
const batchCode = document.querySelector('#batch-code');
const batchStarted = document.querySelector('#batch-started');
const batchStartButton = document.querySelector('#batch-start');
const batchEndButton = document.querySelector('#batch-end');
const batchFeedback = document.querySelector('#batch-feedback');
const exportBatch = document.querySelector('#export-batch');
const seriesBatch = document.querySelector('#series-batch');
const seriesInterval = document.querySelector('#series-interval');
const startDialog = document.querySelector('#batch-start-dialog');
const startForm = document.querySelector('#batch-start-form');
const startSubmit = document.querySelector('#batch-start-submit');
const startError = document.querySelector('#batch-start-error');
const batchCodeInput = document.querySelector('#batch-code-input');
const batchNotesInput = document.querySelector('#batch-notes-input');
const endDialog = document.querySelector('#batch-end-dialog');
const endConfirm = document.querySelector('#batch-end-confirm');
const endError = document.querySelector('#batch-end-error');
const summaryDialog = document.querySelector('#batch-summary-dialog');
const calibrationBody = document.querySelector('#calibration-body');
const historyBody = document.querySelector('#calibration-history-body');
const calibrationForm = document.querySelector('#calibration-form');
const calibrationPump = document.querySelector('#calibration-pump');
const calibrationValue = document.querySelector('#calibration-value');
const calibrationMethod = document.querySelector('#calibration-method');
const calibrationNotes = document.querySelector('#calibration-notes');
const calibrationSave = document.querySelector('#calibration-save');
const calibrationFeedback = document.querySelector('#calibration-feedback');
const calibrationFilter = document.querySelector('#calibration-filter');
const calibrationDialog = document.querySelector('#calibration-dialog');
const calibrationConfirm = document.querySelector('#calibration-confirm');
const calibrationError = document.querySelector('#calibration-error');
const relayStatuses = new Map();
let calibrations = [];
let pendingCalibration = null;
let batches = [];
let activeBatch = null;
let endingBatch = null;
let interval;
let request;
let generation = 0;
let paused = false;

function formatTime(value) {
  if (!value) return '-';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '-' : new Intl.DateTimeFormat('id-ID', {
    day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).format(date);
}

function formatSensor(value) {
  if (value === null || value === undefined || value === '' ||
      (typeof value !== 'number' && typeof value !== 'string') || !Number.isFinite(Number(value))) return '-';
  return String(value);
}

function setApiStatus(state, text) {
  apiDot.className = `status-dot ${state}`;
  apiStatus.textContent = text;
}

function setDeviceStatus(state) {
  const labels = { online: 'ONLINE', offline: 'OFFLINE', neutral: 'TIDAK DIKETAHUI' };
  deviceStatus.className = `badge badge-${state}`;
  const dot = document.createElement('span');
  dot.className = `status-dot ${state}`;
  deviceStatus.replaceChildren(dot, document.createTextNode(` ${labels[state]}`));
}

function showFeedback(message, state = '') {
  feedback.className = `feedback ${state}`;
  feedback.textContent = message;
}

function renderDevices(devices, selectedId) {
  const ids = new Set();
  for (const device of devices) {
    if (typeof device.device_id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(device.device_id)) ids.add(device.device_id);
  }
  ids.add(selectedId);
  const options = Array.from(ids).sort();
  const existing = Array.from(deviceSelect.options, (option) => option.value);
  if (options.length !== existing.length || options.some((id, index) => id !== existing[index])) {
    deviceSelect.replaceChildren(...options.map((id) => new Option(id, id, false, id === selectedId)));
  }
  const current = devices.find((device) => device.device_id === selectedId);
  setDeviceStatus(current?.is_online === true ? 'online' : current?.is_online === false ? 'offline' : 'neutral');
  lastSeen.textContent = formatTime(current?.last_seen_at);
}

function renderTelemetry(telemetry) {
  document.querySelectorAll('[data-sensor]').forEach((element) => {
    element.textContent = formatSensor(telemetry?.[element.dataset.sensor]);
  });
  telemetryTime.textContent = telemetry ? formatTime(telemetry.recorded_at) : 'Belum ada data';
  for (const pump of pumps) {
    const active = telemetry?.relays?.[pump.key];
    const indicator = relayStatuses.get(pump.key);
    indicator.className = `relay-status ${active === true ? 'active' : active === false ? 'inactive' : ''}`;
    const dot = document.createElement('span');
    dot.className = `status-dot ${active === true ? 'online' : ''}`;
    indicator.replaceChildren(dot, document.createTextNode(active === true ? 'AKTIF' : active === false ? 'NONAKTIF' : 'TIDAK DIKETAHUI'));
  }
}

function emptyTable(body, columns, message) {
  const row = document.createElement('tr');
  const cell = document.createElement('td');
  cell.colSpan = columns;
  cell.className = 'table-empty';
  cell.textContent = message;
  row.append(cell);
  body.replaceChildren(row);
}

function renderLogs(logs) {
  if (!logs.length) return emptyTable(logBody, 5, 'Belum ada aktivitas relay.');
  const rows = logs.slice(0, 10).map((log) => {
    const row = document.createElement('tr');
    const values = [formatTime(log.recorded_at), log.pump ?? '-', log.action ?? '-', log.source ?? '-', log.reason || '-'];
    values.forEach((value, index) => {
      const cell = document.createElement('td');
      if (index === 2) {
        const label = document.createElement('span');
        label.className = `log-action ${value === 'ON' ? 'on' : value === 'BLOCKED' ? 'blocked' : ''}`;
        label.textContent = value;
        cell.append(label);
      } else {
        cell.textContent = value;
      }
      row.append(cell);
    });
    return row;
  });
  logBody.replaceChildren(...rows);
}

function renderDataset(events) {
  if (!events.length) return emptyTable(datasetBody, datasetColumns.length, 'Belum ada event pompa.');
  datasetBody.replaceChildren(...events.slice(0, 100).map((event) => textRow(datasetColumns.map((column) => {
    const value = event[column];
    if (column === 'recorded_at') return formatTime(value);
    return value === null || value === undefined || value === '' ? '-' : String(value);
  }))));
}

function updateExportLinks() {
  const query = new URLSearchParams({ device_id: deviceSelect.value });
  if (exportBatch.value) query.set('batch_id', exportBatch.value);
  for (const format of ['csv', 'json']) {
    query.set('format', format);
    document.querySelector(`#export-${format}`).href = `./api/export/training-relay-events?${query}`;
  }
}

function batchName(batch) {
  return batch.batch_code ?? batch.crop_name;
}

function fillBatchSelect(select, emptyLabel) {
  const selected = select.value;
  const choices = [['', emptyLabel], ...batches.map((batch) => [String(batch.batch_id), `${batchName(batch)}${batch.is_active ? ' (aktif)' : ''}`])];
  const signature = JSON.stringify(choices);
  // Rebuilding on every poll would close an open dropdown.
  if (select.signature === signature) return;
  select.signature = signature;
  select.replaceChildren(...choices.map(([value, label]) => {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = label;
    return option;
  }));
  select.value = choices.some(([value]) => value === selected) ? selected : '';
}

function renderBatches(list, message = '') {
  batches = list ?? [];
  activeBatch = batches.find((batch) => batch.is_active) ?? null;
  batchBadge.className = `badge ${activeBatch ? 'badge-active' : 'badge-idle'}`;
  batchBadge.textContent = !list ? 'TIDAK DIKETAHUI' : activeBatch ? 'BATCH AKTIF' : 'TIDAK ADA BATCH';
  batchCode.textContent = activeBatch ? batchName(activeBatch) : '-';
  batchStarted.textContent = message
    || (activeBatch ? `Mulai ${formatTime(activeBatch.started_at)}` : 'Event pompa saat ini tidak masuk batch mana pun.');
  batchStartButton.disabled = !list;
  batchEndButton.disabled = !activeBatch;
  // A failed poll keeps the current choices, so a selection is never silently reset.
  if (list) {
    fillBatchSelect(exportBatch, 'Semua batch');
    fillBatchSelect(seriesBatch, 'Batch aktif');
  }
  updateExportLinks();
}

function renderRuns(runs) {
  if (!runs.length) return emptyTable(runBody, 7, 'Belum ada siklus pompa.');
  const rows = runs.slice(0, 10).map((run) => {
    const row = document.createElement('tr');
    const batch = batches.find((item) => String(item.batch_id) === String(run.batch_id));
    const values = [
      formatTime(run.started_at), run.pump ?? '-', formatSensor(run.duration_ms), formatSensor(run.estimated_ml_calc),
      formatSensor(run.water_level_cm ?? run.water_level_before), formatSensor(run.hst), batch ? batchName(batch) : '-',
    ];
    for (const value of values) {
      const cell = document.createElement('td');
      cell.textContent = value;
      row.append(cell);
    }
    return row;
  });
  runBody.replaceChildren(...rows);
}

function textRow(values) {
  const row = document.createElement('tr');
  for (const value of values) {
    const cell = document.createElement('td');
    cell.textContent = value;
    row.append(cell);
  }
  return row;
}

function renderHistory() {
  const rows = calibrations
    .filter((item) => !calibrationFilter.value || item.pump === calibrationFilter.value)
    .flatMap((item) => item.history ?? [])
    .map((entry) => textRow([
      String(entry.calibration_id), entry.pump, formatSensor(entry.ml_per_ms), entry.is_active ? 'Aktif' : 'Lama',
      formatTime(entry.effective_from), formatTime(entry.effective_to), entry.method ?? '-', entry.notes ?? '-',
    ]));
  if (!rows.length) return emptyTable(historyBody, 8, 'Belum ada revisi kalibrasi.');
  historyBody.replaceChildren(...rows);
}

function renderCalibrations(list, message = '') {
  calibrations = list ?? [];
  calibrationSave.disabled = !list;
  if (!list) {
    emptyTable(calibrationBody, 6, message);
    emptyTable(historyBody, 8, message);
    return;
  }
  calibrationBody.replaceChildren(...pumps.map((pump) => {
    const active = calibrations.find((item) => item.pump === pump.key)?.active;
    return textRow([
      pump.key, `CH${pump.channel}`, active ? formatSensor(active.ml_per_ms) : 'Belum dikalibrasi',
      active ? String(active.calibration_id) : '-', formatTime(active?.effective_from), active?.method ?? '-',
    ]);
  }));
  renderHistory();
}

async function getList(path, signal) {
  const response = await fetch(path, { signal, cache: 'no-store' });
  if (!response.ok) {
    let data;
    try { data = await response.json(); } catch { data = null; }
    throw new Error(data?.error ?? `HTTP ${response.status}`);
  }
  const data = await response.json();
  if (!Array.isArray(data)) throw new Error('Respons API tidak valid');
  return data;
}

async function refresh() {
  if (request) return;
  const id = deviceSelect.value;
  const currentGeneration = generation;
  const controller = new AbortController();
  request = controller;
  const timeout = setTimeout(() => controller.abort(), 8000);
  const prefix = `./api/devices/${encodeURIComponent(id)}`;
  const results = await Promise.allSettled([
    getList('./api/devices', controller.signal),
    getList(`${prefix}/telemetry?limit=1`, controller.signal),
    getList(`${prefix}/relay-logs?limit=10`, controller.signal),
    getList(`${prefix}/relay-runs?limit=10`, controller.signal),
    getList(`./api/batches?device_id=${encodeURIComponent(id)}`, controller.signal),
    getList(`./api/calibrations?device_id=${encodeURIComponent(id)}`, controller.signal),
    getList(`${prefix}/training-events?limit=100`, controller.signal),
  ]);
  clearTimeout(timeout);
  if (request === controller) request = null;
  if (currentGeneration !== generation) return;
  const [devices, telemetry, logs, runs, batchList, calibrationList, dataset] = results;
  // These panels show their own errors so monitoring status stays accurate before migration.
  if (dataset.status === 'fulfilled') renderDataset(dataset.value);
  else emptyTable(datasetBody, datasetColumns.length, `Gagal memuat dataset: ${dataset.reason.message}`);
  if (batchList.status === 'fulfilled') renderBatches(batchList.value);
  else renderBatches(null, `Gagal memuat batch: ${batchList.reason.message}`);
  if (calibrationList.status === 'fulfilled') renderCalibrations(calibrationList.value);
  else renderCalibrations(null, `Gagal memuat kalibrasi: ${calibrationList.reason.message}`);
  if (runs.status === 'fulfilled') renderRuns(runs.value);
  else emptyTable(runBody, 7, 'Gagal memuat riwayat pompa.');
  if (devices.status === 'fulfilled') renderDevices(devices.value, id);
  else { setDeviceStatus('neutral'); lastSeen.textContent = '-'; }
  if (telemetry.status === 'fulfilled') {
    renderTelemetry(telemetry.value[0] ?? null);
  } else {
    renderTelemetry(null);
    telemetryTime.textContent = 'Gagal memuat data';
  }
  if (logs.status === 'fulfilled') renderLogs(logs.value);
  else emptyTable(logBody, 5, 'Gagal memuat aktivitas relay.');
  const failures = results.slice(0, 4).filter((result) => result.status === 'rejected').length;
  if (!failures) setApiStatus('online', 'API terhubung');
  else if (failures === 4) setApiStatus('offline', 'API tidak tersedia');
  else setApiStatus('partial', 'Sebagian data gagal dimuat');
}

function cancelRefresh() {
  generation++;
  if (request) request.abort();
  request = null;
}

function startPolling() {
  void refresh();
  interval = setInterval(() => void refresh(), 3000);
}

function updatePollingLabel() {
  togglePolling.textContent = paused ? 'Lanjutkan' : 'Jeda';
  togglePolling.setAttribute('aria-pressed', String(paused));
  pollStatus.textContent = paused ? 'Pembaruan dijeda' : 'Pembaruan setiap 3 detik';
  pollDot.className = `pulse-dot ${paused ? '' : 'active'}`;
}

async function sendCommand(command, button) {
  const id = deviceSelect.value;
  button.disabled = true;
  showFeedback(`Mengirim perintah ke ${id}...`);
  try {
    const response = await fetch(`./api/devices/${encodeURIComponent(id)}/cmd/relay`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...command, source: 'MANUAL_WEB' }),
    });
    let data;
    try { data = await response.json(); } catch { data = null; }
    if (response.status !== 202) throw new Error(`HTTP ${response.status}${data?.error ? `: ${data.error}` : ''}`);
    showFeedback(`Perintah ke ${id} dikirim (202). Tunggu telemetri atau log untuk konfirmasi perangkat.`, 'success');
    if (!paused && deviceSelect.value === id) void refresh();
  } catch (error) {
    showFeedback(`Perintah ke ${id} gagal: ${error.message}`, 'error');
  } finally {
    button.disabled = false;
  }
}

async function postJson(path, body) {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  let data;
  try { data = await response.json(); } catch { data = null; }
  if (!response.ok) throw new Error(data?.error ?? `HTTP ${response.status}`);
  return data;
}

function showBatchFeedback(message, state = '') {
  batchFeedback.className = `feedback ${state}`;
  batchFeedback.textContent = message;
}

// Fetched rather than linked so API errors are shown instead of being saved as a file.
async function downloadSeries(format, button) {
  const query = new URLSearchParams({ device_id: deviceSelect.value, interval: seriesInterval.value, format });
  if (seriesBatch.value) query.set('batch_id', seriesBatch.value);
  button.disabled = true;
  showBatchFeedback('Menyiapkan time series...');
  try {
    const response = await fetch(`./api/timeseries/export?${query}`, { cache: 'no-store' });
    if (!response.ok) {
      let data;
      try { data = await response.json(); } catch { data = null; }
      throw new Error(data?.error ?? `HTTP ${response.status}`);
    }
    const link = document.createElement('a');
    link.download = response.headers.get('content-disposition')?.match(/filename="([^"]+)"/)?.[1] ?? `timeseries.${format}`;
    link.href = URL.createObjectURL(await response.blob());
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    showBatchFeedback(`${link.download} diunduh.`, 'success');
  } catch (error) {
    showBatchFeedback(`Gagal mengunduh time series: ${error.message}`, 'error');
  } finally {
    button.disabled = false;
  }
}

// Discards any in-flight poll, which may still hold the previous state.
function reloadNow() {
  cancelRefresh();
  return refresh();
}

function reviewCalibration(event) {
  event.preventDefault();
  const value = Number(calibrationValue.value);
  pendingCalibration = {
    device_id: deviceSelect.value, pump: calibrationPump.value, ml_per_ms: value,
    method: calibrationMethod.value, notes: calibrationNotes.value,
  };
  const active = calibrations.find((item) => item.pump === pendingCalibration.pump)?.active;
  calibrationError.textContent = '';
  document.querySelector('#calibration-dialog-text').textContent =
    `${pendingCalibration.pump} di ${pendingCalibration.device_id}: ${active ? formatSensor(active.ml_per_ms) : 'belum ada'} → ${value} mL/ms `
    + `(5000 ms ≈ ${Number((value * 5000).toFixed(3))} mL). Berlaku untuk event setelah disimpan.`;
  calibrationDialog.showModal();
}

async function saveCalibration() {
  calibrationConfirm.disabled = true;
  calibrationError.textContent = '';
  try {
    const { calibration } = await postJson('./api/calibrations', pendingCalibration);
    calibrationDialog.close();
    calibrationForm.reset();
    calibrationFeedback.className = 'feedback success';
    calibrationFeedback.textContent = `Revisi ${calibration.calibration_id} untuk ${calibration.pump} disimpan.`;
    await reloadNow();
  } catch (error) {
    calibrationError.textContent = `Gagal menyimpan: ${error.message}`;
  } finally {
    calibrationConfirm.disabled = false;
  }
}

async function startBatch(event) {
  event.preventDefault();
  const id = deviceSelect.value;
  startSubmit.disabled = true;
  startError.textContent = '';
  try {
    const { batch, ended } = await postJson('./api/batches/start', {
      device_id: id, batch_code: batchCodeInput.value, notes: batchNotesInput.value,
    });
    startDialog.close();
    showBatchFeedback(`Batch ${batch.batch_code} dimulai.${ended ? ` Batch ${batchName(ended)} diakhiri.` : ''}`, 'success');
    await reloadNow();
  } catch (error) {
    startError.textContent = `Gagal memulai batch: ${error.message}`;
  } finally {
    startSubmit.disabled = false;
  }
}

function showBatchSummary({ batch, summary }) {
  const list = document.createElement('ul');
  const lines = [
    `Kode: ${batchName(batch)}`,
    `Mulai: ${formatTime(batch.started_at)}`,
    `Berakhir: ${formatTime(batch.ended_at)}`,
    ...summary.map((pump) => `${pump.pump}: ${pump.runs}x, ${formatSensor(pump.duration_ms)} ms, ${formatSensor(pump.estimated_ml)} mL`),
    ...(summary.length ? [] : ['Tidak ada aktivitas pompa tercatat.']),
  ];
  for (const line of lines) {
    const item = document.createElement('li');
    item.textContent = line;
    list.append(item);
  }
  document.querySelector('#batch-summary').replaceChildren(list);
  summaryDialog.showModal();
}

async function endBatch() {
  endConfirm.disabled = true;
  endError.textContent = '';
  try {
    const result = await postJson(`./api/batches/${encodeURIComponent(endingBatch.batch_id)}/end`, {});
    endDialog.close();
    showBatchFeedback(`Batch ${batchName(result.batch)} diakhiri.`, 'success');
    showBatchSummary(result);
    await reloadNow();
    exportBatch.value = String(result.batch.batch_id);
    updateExportLinks();
  } catch (error) {
    endError.textContent = `Gagal mengakhiri batch: ${error.message}`;
    await reloadNow();
  } finally {
    endConfirm.disabled = false;
  }
}

function createPumpCards() {
  for (const pump of pumps) {
    const card = document.createElement('article');
    card.className = 'pump-card';
    card.innerHTML = `
      <div class="pump-top"><span class="pump-symbol" aria-hidden="true">◈</span><span class="pump-channel">CH 0${pump.channel}</span></div>
      <h3 class="pump-name">${pump.name}</h3>
      <div class="pump-key">${pump.key}</div>
      <div class="relay-status"><span class="status-dot"></span> TIDAK DIKETAHUI</div>
      <label class="duration-label" for="duration-${pump.key}">Durasi berjalan</label>
      <div class="duration-wrap"><input id="duration-${pump.key}" type="number" inputmode="numeric" min="0" max="4294967295" step="1" ${pump.channel < 5 ? 'value="5000"' : 'placeholder="0"'}><span>ms</span></div>
      <div class="pump-actions"><button class="button button-on" type="button">ON</button><button class="button button-off" type="button">OFF</button></div>`;
    const input = card.querySelector('input');
    const [on, off] = card.querySelectorAll('button');
    relayStatuses.set(pump.key, card.querySelector('.relay-status'));
    on.addEventListener('click', () => {
      const text = input.value.trim();
      const duration = Number(text);
      if (text && (!Number.isInteger(duration) || duration < 0 || duration > 4294967295 || !/^\d+$/.test(text))) {
        showFeedback('Durasi harus berupa bilangan bulat antara 0 dan 4294967295 ms.', 'error');
        input.focus();
        return;
      }
      const command = { pump: pump.key, state: true };
      if (text) command.duration_ms = duration;
      void sendCommand(command, on);
    });
    off.addEventListener('click', () => void sendCommand({ pump: pump.key, state: false }, off));
    pumpGrid.append(card);
  }
}

createPumpCards();
batchStartButton.addEventListener('click', () => {
  startForm.reset();
  startError.textContent = '';
  document.querySelector('#batch-start-text').textContent = activeBatch
    ? `Batch aktif ${batchName(activeBatch)} akan diakhiri otomatis. Pastikan semua pompa mati.`
    : `Batch baru untuk ${deviceSelect.value}. HST dihitung mulai hari ini.`;
  startDialog.showModal();
});
startForm.addEventListener('submit', (event) => void startBatch(event));
document.querySelector('#batch-start-cancel').addEventListener('click', () => startDialog.close());
batchEndButton.addEventListener('click', () => {
  if (!activeBatch) return;
  endingBatch = activeBatch;
  endError.textContent = '';
  document.querySelector('#batch-end-text').textContent =
    `Batch ${batchName(endingBatch)} (mulai ${formatTime(endingBatch.started_at)}) akan ditutup dan tidak dapat diaktifkan lagi. Pastikan semua pompa mati.`;
  endDialog.showModal();
});
endConfirm.addEventListener('click', () => void endBatch());
document.querySelector('#batch-end-cancel').addEventListener('click', () => endDialog.close());
document.querySelector('#batch-summary-close').addEventListener('click', () => summaryDialog.close());
updateExportLinks();
for (const format of ['csv', 'json']) {
  document.querySelector(`#series-${format}`).addEventListener('click', (event) => void downloadSeries(format, event.currentTarget));
}
calibrationForm.addEventListener('submit', reviewCalibration);
calibrationConfirm.addEventListener('click', () => void saveCalibration());
document.querySelector('#calibration-cancel').addEventListener('click', () => calibrationDialog.close());
calibrationFilter.addEventListener('change', renderHistory);
document.querySelector('#all-off').addEventListener('click', (event) => void sendCommand({ all_off: true }, event.currentTarget));
togglePolling.addEventListener('click', () => {
  paused = !paused;
  if (paused) { clearInterval(interval); cancelRefresh(); }
  else startPolling();
  updatePollingLabel();
});
deviceSelect.addEventListener('change', () => {
  cancelRefresh();
  setDeviceStatus('neutral');
  lastSeen.textContent = '-';
  renderTelemetry(null);
  emptyTable(logBody, 5, 'Menunggu data aktivitas...');
  emptyTable(datasetBody, datasetColumns.length, 'Menunggu data dataset...');
  emptyTable(runBody, 7, 'Menunggu data pompa...');
  // Batch ids belong to the previous device.
  exportBatch.value = '';
  seriesBatch.value = '';
  renderBatches(null, 'Memeriksa batch aktif...');
  showBatchFeedback('');
  renderCalibrations(null, 'Menunggu data kalibrasi...');
  calibrationForm.reset();
  calibrationFeedback.textContent = '';
  showFeedback('Belum ada perintah dikirim.');
  void refresh();
});
updatePollingLabel();
startPolling();
