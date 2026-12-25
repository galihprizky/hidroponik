# Backend hidroponik

Backend Node.js 20+ dengan broker MQTT terintegrasi untuk telemetri dan kontrol manual ESP32 melalui PostgreSQL. Proyek menggunakan tabel dan view yang sudah ada; backend tidak membuat atau memodifikasi skema saat berjalan.

## Migrasi dataset training

Jalankan berurutan dari folder backend dengan pemilik tabel (cadangkan database lebih dulu). Tiap file berjalan dalam satu transaksi. `002`, `003`, dan `004` aman diulang; `001` ditolak tanpa perubahan setelah `003` diterapkan.

```powershell
$psql = "C:\Program Files\PostgreSQL\17\bin\psql.exe"
& $psql -v ON_ERROR_STOP=1 -h localhost -U postgres -d DB_HIDROPONIK -f migrations\001_training_context.sql
& $psql -v ON_ERROR_STOP=1 -h localhost -U postgres -d DB_HIDROPONIK -f migrations\002_relay_context_trigger.sql
& $psql -v ON_ERROR_STOP=1 -h localhost -U postgres -d DB_HIDROPONIK -f migrations\003_batch_lifecycle.sql
& $psql -v ON_ERROR_STOP=1 -h localhost -U postgres -d DB_HIDROPONIK -f migrations\004_calibration_revisions.sql
```

- `001` menambahkan tabel batch, kalibrasi, dan anotasi, kolom konteks pada tabel log, view `v_training_relay_events`, serta kolom konteks di akhir `v_relay_run_history`.
- `002` menambahkan trigger pada `relay_state_logs` yang mengisi kolom yang masih `NULL`: `batch_id` (batch aktif), `hst_at_event` (tanggal WIB dikurangi `planted_at`, minimal 0), `calibration_id`, `water_level_at_event`, dan `estimated_ml` (hanya `OFF` dengan `duration_ms`). Juga trigger pada `devices` yang mengisi `name` kosong dengan `device_id` agar upsert telemetri berhasil.
- `003` menambahkan `batch_code`, `started_at`, dan `ended_at` pada `crop_batches` (batch lama mendapat kode `BATCH-<id>`), serta membuat kedua view hanya memakai `batch_id` yang tersimpan pada event. Event tanpa batch tetap `NULL`. Ekspor mendapat kolom `calibration_id`; `estimated_ml_calc` hanya terisi pada baris `OFF`; HST tidak pernah negatif dan memakai tanggal WIB. `/relay-runs` mendapat `reason`, `boot_id`, `seq` (dari event `OFF`) serta `start_reason`, `start_seq` (dari event `ON`).

Ingest menyimpan `boot_id` (1–64 karakter ASCII) dan `seq` (integer ≥ 0) dari event relay; nilai tidak valid menjadi `NULL`. Sebelum `001` dijalankan, event tetap disimpan tanpa kedua nilai itu. Telemetri belum menyimpannya.

### Siklus batch

Gunakan panel **Siklus batch** di dashboard atau API berikut. Memulai batch otomatis mengakhiri batch aktif sebelumnya dalam satu transaksi; mengakhiri batch mengisi `ended_at` dan mencatat `BATCH_END` di `system_annotations`. Batch yang sudah diakhiri tidak dapat diaktifkan lagi. `planted_at` diisi tanggal mulai (WIB) dan `crop_name` sama dengan `batch_code`; ubah lewat SQL bila tanggal tanam berbeda (hanya berlaku untuk HST event berikutnya). Matikan semua pompa sebelum berpindah batch, karena event `ON` dan `OFF` dicatat pada batch yang aktif saat masing-masing event tiba.

| Metode | Endpoint | Isi | Hasil |
| --- | --- | --- | --- |
| GET | `/api/batches?device_id=hydro_tower_01` | - | Daftar batch; `is_active` menandai batch aktif |
| POST | `/api/batches/start` | `device_id`, `batch_code`, `notes` (opsional, maks. 255) | `201` `{batch, ended}`; `404` device; `409` kode sudah dipakai |
| POST | `/api/batches/:id/end` | `{}` dengan `Content-Type: application/json` | `200` `{batch, summary}`; `404` batch; `409` bukan batch aktif |

`batch_code` 1–64 karakter huruf, angka, `_`, `.`, atau `-` (diawali huruf/angka), unik per device. Sebelum migrasi, endpoint batch menghasilkan `503`. Sama seperti endpoint kontrol, tidak ada autentikasi.

```powershell
'{"device_id":"hydro_tower_01","batch_code":"SELADA-2027-01"}' | curl.exe -X POST http://localhost:3030/api/batches/start -H "Content-Type: application/json" --data-binary "@-"
curl.exe "http://localhost:3030/api/batches?device_id=hydro_tower_01"
'{}' | curl.exe -X POST http://localhost:3030/api/batches/<BATCH_ID>/end -H "Content-Type: application/json" --data-binary "@-"
```

Periksa di `psql` (`\c "DB_HIDROPONIK"`): `aktif` harus 1 selama ada batch berjalan (0 setelah diakhiri), dan event baru harus menunjuk ke batch aktif.

```sql
SELECT device_id, count(*) FILTER (WHERE is_active) AS aktif FROM crop_batches GROUP BY device_id;
SELECT r.recorded_at, r.pump, r.action, b.batch_code, b.is_active
  FROM relay_state_logs r LEFT JOIN crop_batches b USING (batch_id)
 WHERE r.device_id = 'hydro_tower_01' ORDER BY r.recorded_at DESC LIMIT 5;
```

### Ekspor time series

`GET /api/timeseries/export` menghasilkan satu baris per interval selama batch, untuk diunduh sebagai file. Tombol **Download CSV/JSON** pada panel batch memakai endpoint ini.

| Parameter | Nilai |
| --- | --- |
| `device_id` | wajib |
| `batch_id` | opsional; default batch aktif (`404` jika tidak ada) |
| `interval` | `1m` (default) atau `5m` |
| `format` | `json` (default) atau `csv` |

Kolom: `time_wib` (awal interval, WIB), `batch_id`, `batch_code`, `hst`, `telemetry_samples`, rata-rata `ph`, `ppm`, `ec`, `water_temp_c`, `water_level_cm`, lalu `<pompa>_duration_ms` dan `<pompa>_estimated_ml_calc` untuk kelima pompa, serta `blocked_count`.

- Telemetri diambil dari rentang waktu batch (`started_at` sampai `ended_at`, batch berikutnya, atau sekarang). Event relay diambil dari `batch_id` yang tersimpan. Tidak ada forward-fill.
- Interval tanpa telemetri tetap ada dengan `telemetry_samples` 0 dan nilai sensor kosong.
- Durasi dan mL dijumlahkan dari event `OFF`, pada interval saat pompa mati. `0` berarti tidak ada event; kosong berarti nilainya tidak diketahui (misalnya belum ada kalibrasi).
- Interval pertama dan terakhir bisa tidak penuh. Maksimum 200000 baris (sekitar 138 hari pada `1m`).
- Memerlukan migrasi `001`–`003`.

Uji di Linux; `-D -` menampilkan header dan `-OJ` menyimpan dengan nama dari `Content-Disposition`:

```bash
curl -sS -D - -OJ "http://localhost:3030/api/timeseries/export?device_id=hydro_tower_01&interval=5m&format=csv"
```

```
Content-Disposition: attachment; filename="timeseries_hydro_tower_01_batch-2_5m.csv"
```

Di PowerShell gunakan `curl.exe` dengan opsi yang sama. Untuk batch tertentu tambahkan `&batch_id=<ID>`.

### Kalibrasi pompa

`004` menambahkan `method`, `is_active`, dan `effective_to` pada `pump_calibrations`, menjamin satu revisi aktif per pompa, dan menolak `DELETE` atau perubahan nilai kalibrasi (append-only). Gunakan panel **Kalibrasi pompa** di dashboard atau API:

| Metode | Endpoint | Isi | Hasil |
| --- | --- | --- | --- |
| GET | `/api/calibrations?device_id=hydro_tower_01` | - | 5 pompa: `{pump, channel, active, history}`, riwayat terbaru lebih dulu |
| POST | `/api/calibrations` | `device_id`, `pump`, `ml_per_ms`, `method` dan `notes` (opsional, maks. 255) | `201` `{calibration, previous}`; `404` device |

`ml_per_ms` berupa angka 0.000001–1: volume terukur (mL) dibagi durasi pompa (ms), misalnya 10 mL dalam 5000 ms = `0.002`. Sebelum migrasi endpoint menghasilkan `503`. Tidak ada autentikasi.

```powershell
'{"device_id":"hydro_tower_01","pump":"pump_a","ml_per_ms":0.0021,"method":"Gelas ukur","notes":"rata-rata 3x 5000 ms"}' | curl.exe -X POST http://localhost:3030/api/calibrations -H "Content-Type: application/json" --data-binary "@-"
curl.exe "http://localhost:3030/api/calibrations?device_id=hydro_tower_01"
```

Isi kalibrasi **sebelum** mengumpulkan data. Tiap event menyimpan `calibration_id` yang berlaku saat tiba (dan `estimated_ml` pada baris `OFF`), sehingga revisi baru tidak mengubah data lama; event tanpa kalibrasi tetap `NULL`. Cek histori di `psql`:

```sql
SELECT calibration_id, pump_key, ml_per_ms, is_active, effective_from, effective_to, method, notes
  FROM pump_calibrations WHERE device_id = 'hydro_tower_01' ORDER BY pump_key, effective_from DESC;
SELECT r.recorded_at, r.pump, r.calibration_id, c.ml_per_ms, r.duration_ms, r.estimated_ml
  FROM relay_state_logs r JOIN pump_calibrations c USING (calibration_id)
 WHERE r.action = 'OFF' ORDER BY r.recorded_at DESC LIMIT 10;
```

### Verifikasi di psql

Buka `psql -h localhost -U postgres`, lalu jalankan. Data uji dibatalkan oleh `ROLLBACK`.

```sql
\c "DB_HIDROPONIK"
SELECT tgname, tgrelid::regclass FROM pg_trigger
 WHERE tgname IN ('trg_relay_event_context', 'trg_devices_default_name');

BEGIN;
INSERT INTO devices (device_id) VALUES ('verify_tower');
INSERT INTO crop_batches (device_id, crop_name, planted_at) VALUES ('verify_tower', 'uji', CURRENT_DATE - 9);
INSERT INTO pump_calibrations (device_id, pump_key, ml_per_ms) VALUES ('verify_tower', 'pump_a', 0.002);
INSERT INTO relay_state_logs (device_id, mode, channel, pump, action, is_active, duration_ms, water_level_ref)
VALUES ('verify_tower', 'MANUAL', 1, 'pump_a', 'OFF', false, 5000, 35);
SELECT batch_id, hst, duration_ms, ml_per_ms, estimated_ml_calc, water_level_cm
  FROM v_training_relay_events WHERE device_id = 'verify_tower';
-- Harapan: batch_id terisi, hst 9, estimated_ml_calc 10.000, water_level_cm 35.00
ROLLBACK;

-- Data asli setelah pompa dijalankan
SELECT recorded_at, pump, action, batch_id, hst, duration_ms, estimated_ml_calc, water_level_cm
  FROM v_training_relay_events WHERE device_id = 'hydro_tower_01' ORDER BY recorded_at DESC LIMIT 10;
```

Tes migrasi dilewati kecuali `TEST_DATABASE_URL` diisi. Gunakan database pengembangan: perubahan di-rollback, tetapi tabel terkunci selama tes berjalan.

```powershell
$env:TEST_DATABASE_URL = "postgresql://postgres:<PASSWORD>@localhost:5432/DB_HIDROPONIK"; npm test
```

## Konfigurasi

1. Pastikan database `DB_HIDROPONIK` dan skema yang disebutkan tersedia. Nama database PostgreSQL peka huruf besar/kecil jika dibuat dengan tanda kutip.
2. Salin `.env.example` menjadi `.env`. Isi `DATABASE_URL` dengan username dan password PostgreSQL Anda. Encode karakter khusus dalam username/password URL menggunakan percent-encoding.
3. Isi `MQTT_USERNAME` dan `MQTT_PASSWORD` dengan kredensial broker yang kuat. Keduanya wajib; backend menolak dijalankan jika kosong. Jangan bagikan `.env`.
4. Jalankan `npm install`, lalu `npm start` atau `npm run dev`. Uji dengan `npm test`.

### Dashboard web

Buka `http://localhost:3030` (atau port `PORT` yang dikonfigurasi) setelah backend berjalan. Dashboard memilih `hydro_tower_01` secara default; perangkat lain yang terdaftar dapat dipilih. Data diperbarui setiap 3 detik dan dapat dijeda. Status dan sensor berasal dari telemetri terakhir, bukan konfirmasi langsung perangkat; jika data gagal dimuat atau belum tersedia, status ditampilkan sebagai tidak diketahui.

Pada bagian riwayat perangkat, tabel **Aktivitas terakhir** menampilkan 10 log relay terbaru, **Riwayat durasi pompa** menampilkan 10 siklus ON–OFF terbaru, dan tabel **Dataset training** menampilkan 100 event pompa terbaru dengan kolom yang sama seperti ekspor CSV/JSON (data sensor terbaru tetap ada di kartu sensor). Panel **Siklus batch** menampilkan batch aktif, tombol Mulai/Akhiri Batch, serta unduhan dataset CSV/JSON per batch. Panel **Kalibrasi pompa** menampilkan nilai aktif, form revisi, dan riwayatnya. Tabel mengikuti pengaturan pembaruan dashboard; geser horizontal untuk melihat semua kolom pada layar sempit.

File dashboard dikirim dengan `Cache-Control: no-cache` agar browser memeriksa versi terbaru. Saat mengubah JavaScript atau CSS, perbarui parameter `v` pada referensi aset di `public/index.html`; pastikan reverse proxy tidak mengabaikan query string atau menimpa kebijakan cache.

Saat backend dimulai, log `[PostgreSQL] Diagnostics` menunjukkan database, pengguna, search path, alamat dan port server PostgreSQL, serta apakah `telemetry_logs` ditemukan pada search path dan schema `public`. URL koneksi dan password tidak dicetak. Untuk PM2, lihat dengan `pm2 logs <nama-atau-id>`. Jika pemeriksaan gagal, error ditampilkan di log; aplikasi tetap berjalan dan `/health` melaporkan status koneksi.

Untuk reverse proxy di subpath, buka dashboard dengan garis miring di akhir, misalnya `https://example.com/monitoring-tower/`. Contoh lokasi Nginx berikut meneruskan aset dan API dengan menghapus prefix sebelum mencapai backend:

```nginx
location = /monitoring-tower {
    return 308 /monitoring-tower/$is_args$args;
}

location /monitoring-tower/ {
    proxy_pass http://127.0.0.1:3030/;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
}
```

Garis miring terakhir pada `proxy_pass` diperlukan untuk menghapus prefix. Sesuaikan port dengan `PORT`; konfigurasi ini tidak menambahkan autentikasi, sehingga dashboard dan API tetap hanya boleh diakses melalui jaringan privat tepercaya.

Kontrol pompa menggunakan API yang sama. Durasi default pompa dosing adalah 5000 ms; durasi pompa air kosong mengikuti default firmware, yang dapat berarti tanpa batas otomatis. Tombol `Matikan Semua` mengirim `all_off: true`. Respons `202` hanya menandakan perintah dipublikasikan, bukan jaminan pompa berubah; periksa telemetri dan log. Dashboard tidak menambahkan autentikasi: hanya gunakan pada jaringan privat tepercaya.

Broker terintegrasi mendengarkan pada seluruh antarmuka IPv4 di port yang ditentukan oleh `MQTT_URL` (default 1883), sedangkan client internal terhubung melalui `127.0.0.1`. `MQTT_URL` hanya boleh berupa `mqtt://localhost:1883` atau `mqtt://127.0.0.1:1883`, dengan port yang dapat diubah. Pastikan port tersebut tidak digunakan proses lain.

Pada ESP32, atur `MQTT_HOST` ke alamat IPv4 komputer yang menjalankan backend, `MQTT_PORT` ke port yang sama, dan `MQTT_USER`/`MQTT_PASS` ke kredensial yang sama dengan `.env`. `localhost` pada ESP32 bukan komputer backend. Pastikan keduanya berada pada jaringan yang saling terhubung dan firewall mengizinkan koneksi masuk ke port broker. Broker mendukung MQTT 3.1/3.1.1 dan menggunakan penyimpanan dalam memori: retained messages dan sesi tidak bertahan setelah backend dimulai ulang.

Skema diharapkan menggunakan nilai teks `devices.device_id` pada kolom `device_id` tabel log dan view. Upsert telemetri memasukkan hanya `device_id`, `is_online`, dan `last_seen_at`; kolom `id` harus dibuat otomatis dan kolom perangkat lain harus nullable atau memiliki default agar upsert dapat berjalan (`name` ditangani trigger dari migrasi `002`). View `v_relay_run_history` harus memiliki kolom `device_id` dan `pump`. Kolom `recorded_at` log diisi waktu server database. Filter tanggal bersifat inklusif. Telemetri dan log relay diurutkan berdasarkan `recorded_at` menurun; relay runs berdasarkan `started_at` menurun.

## API

Semua respons berhasil berupa JSON. Kesalahan validasi menghasilkan `400`, perangkat yang tidak terdaftar untuk perintah `404`, dan broker yang terputus `503`. Kesalahan database menghasilkan `500`; detail dicatat di server. `GET /health` memeriksa koneksi database dan MQTT dan menghasilkan `503` bila salah satunya terputus, tetapi tidak membuktikan perangkat online.

| Metode | Endpoint | Parameter |
| --- | --- | --- |
| GET | `/health` | - |
| GET | `/api/devices` | - |
| GET | `/api/devices/:deviceId/telemetry` | `limit`, `from`, `to` |
| GET | `/api/devices/:deviceId/relay-logs` | `limit`, `pump`, `action`, `from`, `to` |
| GET | `/api/devices/:deviceId/relay-runs` | `limit`, `pump` |
| GET | `/api/devices/:deviceId/training-events` | `limit` (baris dataset, terbaru lebih dulu) |
| POST | `/api/devices/:deviceId/cmd/relay` | JSON perintah di bawah |
| GET | `/api/export/training-relay-events` | `format` (`json` default atau `csv`), `device_id`, `batch_id`, `from`, `to` |

Ekspor membaca `v_training_relay_events` (semua filter opsional), diurutkan dari yang terlama, dan diunduh sebagai file. Lebih dari 100000 baris ditolak dengan `400` agar dataset tidak terpotong diam-diam; persempit filter. Sebelum migrasi dijalankan endpoint ini menghasilkan `503`. Kolom `NUMERIC` dan `BIGINT` berupa string pada JSON; `recorded_at` memakai UTC.

`limit` default 100, maksimum 1000. `from` dan `to` menggunakan ISO 8601 lengkap dengan zona waktu, misalnya `2026-01-01T00:00:00Z` (encode `+` dalam URL). `deviceId` hanya boleh berisi huruf ASCII, angka, `_`, dan `-` (maksimum 128 karakter). Nilai `pump`: `pump_a`, `pump_b`, `ph_up`, `ph_down`, `pump_water`. Nilai `action`: `ON`, `OFF`, `BLOCKED`.

Contoh body perintah:

```json
{"pump":"pump_a","state":true,"duration_ms":5000}
```

```json
{"channel":5,"state":false}
```

```json
{"all_off":true}
```

`source` opsional (1–32 karakter `A-Z`, `0-9`, `_`, diawali huruf; misalnya `MANUAL_WEB` atau `AUTO`), boleh disertakan juga pada `all_off`, dan diteruskan ke perangkat tanpa perubahan. Dashboard mengirim `MANUAL_WEB`; backend tidak mengisi default. Backend tidak menulis perintah ke `relay_state_logs`: kolom `source` di sana berasal dari event perangkat, sehingga firmware harus menyalin `source` perintah ke event agar nilainya sama.

Gunakan tepat satu dari `pump` atau `channel` (1–5); `state` boolean wajib. `duration_ms` opsional untuk `state: true`, berupa integer 0–4294967295 atau string angka yang dapat dikonversi menjadi integer dalam rentang tersebut. Nilainya diterbitkan sebagai angka tanpa perubahan; `null` dan string kosong ditolak. Firmware menentukan durasi default jika tidak disediakan; `0` dapat berarti tanpa batas otomatis. Backend tidak menjadwalkan perintah OFF setelah ON. Respons `202` hanya berarti pesan QoS 0 dikirim ke client MQTT, **bukan** konfirmasi perangkat menerima atau menjalankan perintah. Periksa event dan status perangkat untuk mengetahui hasilnya.

## Ingest dan keamanan

Topik `hydroponic/+/telemetry` dan `hydroponic/+/event` menerima JSON; `hydroponic/+/status` menerima teks `online` atau `offline`. Identitas perangkat diambil dari topik; `device_id` dalam JSON, jika ada, harus cocok. `water_level_cm` dan `distance_cm` negatif menjadi SQL `NULL`. Suhu yang tidak ada menjadi `NULL`. Untuk semua sensor, `-1`, `null`, `"NaN"`, dan angka non-finite menjadi `NULL`; JSON dengan token `NaN` mentah tidak valid dan ditolak.

Telemetri membuat atau memperbarui perangkat menjadi online dan memasukkan log dalam satu transaksi. Status mengubah `is_online` dan `last_seen_at` pada perangkat yang sudah ada; event juga memerlukan perangkat yang sudah ada. Jika status atau event tiba sebelum telemetri pertama untuk perangkat baru, pesan itu dicatat sebagai error dan tidak disimpan. Pesan per perangkat diproses sesuai urutan diterima; pesan tidak valid dan kesalahan database dicatat, tetapi tidak dicoba ulang.

Event `ON` memetakan `ph_before`, `ppm_before`, `water_before`, dan `water_temp_before` ke kolom referensi, dengan `is_active = true` dan `duration_ms = NULL`. Event `OFF` menggunakan field `*_after`, menyimpan `duration_ms`, dan mengatur `is_active = false`. Event `BLOCKED` menyimpan `is_active = false`, alasan, dan referensi `*_before` jika tersedia (atau `*_after` jika tidak ada). Nilai `false` pada `BLOCKED` adalah pemetaan event yang diminta, bukan bukti bahwa relay sebelumnya tidak aktif. `water_level_before`/`water_level_after` juga diterima sebagai alternatif. Firmware saat ini tidak mengirim suhu air, sehingga `water_temp_c` dan `water_temp_ref` akan `NULL` sampai firmware menambahkannya.

### Contoh payload MQTT

Topik `hydroponic/sim_hydro_test/telemetry`:

```json
{"device_id":"sim_hydro_test","mode":"MANUAL","uptime_ms":1000,"ph":6.2,"ph_mv":1750,"ppm":600,"ec":1200,"ec_mv":1800,"water_temp_c":25.5,"water_level_cm":35,"distance_cm":25,"relays":{"pump_a":false,"pump_b":false,"ph_up":false,"ph_down":false,"pump_water":false}}
```

Topik `hydroponic/sim_hydro_test/event`:

```json
{"device_id":"sim_hydro_test","mode":"MANUAL","channel":1,"pump":"pump_a","action":"ON","source":"MANUAL_MQTT","reason":"MQTT_MANUAL_ON","uptime_ms":2000,"ph_before":6.2,"ppm_before":600,"water_before":35,"water_temp_before":25.5}
```

```json
{"device_id":"sim_hydro_test","mode":"MANUAL","channel":1,"pump":"pump_a","action":"OFF","source":"MANUAL_MQTT","reason":"MQTT_MANUAL_OFF","uptime_ms":7000,"duration_ms":5000,"ph_after":6.3,"ppm_after":610,"water_after":34.9,"water_temp_after":25.5}
```

```json
{"device_id":"sim_hydro_test","mode":"MANUAL","channel":1,"pump":"pump_a","action":"BLOCKED","source":"MANUAL_MQTT","reason":"WATER_TOO_LOW_FOR_DOSING","uptime_ms":8000,"water_before":3}
```

Topik `hydroponic/sim_hydro_test/status` berisi teks biasa `online` atau `offline`, bukan JSON.

Untuk mengirim contoh tanpa hardware dari PowerShell di folder backend, jalankan backend terlebih dahulu dan isi kredensial MQTT di `.env`, lalu:

```powershell
@'
import 'dotenv/config';
import { once } from 'node:events';
import mqtt from 'mqtt';

const client = mqtt.connect(process.env.MQTT_URL, {
  username: process.env.MQTT_USERNAME,
  password: process.env.MQTT_PASSWORD,
  reconnectPeriod: 0,
});
const topic = 'hydroponic/sim_hydro_test';
const base = { device_id: 'sim_hydro_test', mode: 'MANUAL' };
const messages = [
  ['telemetry', { ...base, uptime_ms: 1000, ph: 6.2, ph_mv: 1750, ppm: 600, ec: 1200, ec_mv: 1800, water_temp_c: 25.5, water_level_cm: 35, distance_cm: 25, relays: { pump_a: false, pump_b: false, ph_up: false, ph_down: false, pump_water: false } }],
  ['status', 'online'],
  ['event', { ...base, channel: 1, pump: 'pump_a', action: 'ON', source: 'MANUAL_MQTT', reason: 'MQTT_MANUAL_ON', uptime_ms: 2000, ph_before: 6.2, ppm_before: 600, water_before: 35, water_temp_before: 25.5 }],
  ['event', { ...base, channel: 1, pump: 'pump_a', action: 'OFF', source: 'MANUAL_MQTT', reason: 'MQTT_MANUAL_OFF', uptime_ms: 7000, duration_ms: 5000, ph_after: 6.3, ppm_after: 610, water_after: 34.9, water_temp_after: 25.5 }],
  ['event', { ...base, channel: 1, pump: 'pump_a', action: 'BLOCKED', source: 'MANUAL_MQTT', reason: 'WATER_TOO_LOW_FOR_DOSING', uptime_ms: 8000, water_before: 3 }],
  ['status', 'offline'],
];
try {
  await once(client, 'connect');
  for (const [kind, data] of messages) {
    await client.publishAsync(`${topic}/${kind}`, typeof data === 'string' ? data : JSON.stringify(data), { qos: 1 });
    console.log(`Sent ${kind}`);
  }
} catch (error) {
  console.error('MQTT test failed:', error.message);
  process.exitCode = 1;
} finally {
  await client.endAsync(true);
}
'@ | node --input-type=module -
```

Contoh ini membuat atau memperbarui `sim_hydro_test` dan menambahkan data uji ke database. Periksa log backend jika penyimpanan gagal; keberhasilan publish MQTT tidak menjamin insert database berhasil.

Jika ESP32 gagal terhubung, periksa alamat IP komputer backend, port, firewall, serta kecocokan username dan password. Jika backend gagal memulai broker dengan `EADDRINUSE`, hentikan atau pindahkan proses lain yang menggunakan port tersebut, atau ubah port pada backend dan ESP32.

Broker mewajibkan autentikasi tetapi **tidak menyediakan TLS atau ACL per perangkat**: setiap client yang mengetahui kredensial dapat membaca dan mengirim ke semua topik, termasuk perintah relay, dan kredensial dikirim tanpa enkripsi. Endpoint HTTP kontrol juga **tidak menyediakan autentikasi atau TLS**. Jangan mengekspos keduanya ke internet atau jaringan tidak tepercaya. Perintah pompa memiliki risiko operasional; pastikan batas durasi dan pengaman fisik pada firmware sesuai instalasi.
