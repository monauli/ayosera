# AYOSERA — Status Pengerjaan & Todo List Pencegahan

Dokumen ini mencatat seluruh pengerjaan yang telah diselesaikan, sisa tugas koordinasi eksternal, dan sistem pencegahan yang dibangun agar masalah selisih dan token kedaluwarsa tidak terulang kembali di masa depan.

---

## 1. Yang Sudah Selesai Dikerjakan (Done)

- [x] **Pemisahan Add-on Sewa Raket dari Revenue Lapangan di Dashboard** (Commit `bc146c5`)
  - Add-on raket kini dikurangkan dari pendapatan lapangan di Dashboard (Court 3 dipotong Rp550rb, Court 2 dipotong Rp300rb). Add-on tetap dilaporkan di export Excel.
- [x] **Perbaikan 27 Booking AYO & Kasus Rp99.000 (Langi 23 Okt)** (Commit `514d4d8`, `ed30768`)
  - 4 booking Langi 23 Okt dinaikkan dari Rp87.000 ke Rp99.000 per booking.
  - Booking Langi 18 Okt (Rp150rb) dan Semi 25 Okt (Rp50rb) yang sempat Rp0 karena terlambat bayar sudah tersinkron.
  - Seluruh 27 booking Oktober yang tertunda sudah berhasil diperbarui ke database.
- [x] **Sistem Rotating Backlog Sync AYO** (Commit `514d4d8`, `ed30768`)
  - Setiap cron berjalan (4x sehari), sistem otomatis mengaudit dan menarik ulang irisan 6 hari lampau secara bergilir (dari tanggal 1 bulan lalu sampai H-2) untuk booking dan payment events sekaligus.
- [x] **Sistem Rotating Backlog Audit Olsera** (Commit `2304220`)
  - Cron Olsera otomatis mengaudit 3 tanggal lampau per putaran. Jika ada order yang diedit/di-void belakangan di Olsera, sistem otomatis mendeteksi dan menarik ulang.
- [x] **Integritas Sewa Raket Sesuai Olsera**
  - Koreksi manual yang membingungkan dihapus; sistem AYOSERA mengikuti laporan riil Olsera apa adanya. Total Sewa Raket Oktober: Rp14.010.000 (345 qty).
- [x] **Rekonsiliasi Omzet Oktober Cocok 100% (Selisih Rp0)**
  - Court: Rp166.701.500 = Rp166.701.500.
  - Pickleball: Rp36.285.000 = Rp36.285.000.
  - Total selisih: **Rp0 (Cocok)**.
- [x] **Perbaruan Token Olsera Internal & Validasi Production**
  - Token baru berhasil dipasang dan lolos tes di server production. Sync Olsera Financial & Sales berjalan normal tanpa error 401.

---

## 2. Fitur Pencegahan Baru yang Dibangun Hari Ini (Done Today)

- [x] **Early-Warning Banner Token Kedaluwarsa di Dashboard Admin**
  - Dashboard sekarang otomatis menampilkan banner peringatan mencolok jika masa berlaku token Olsera tersisa ≤ 7 hari (`AKAN_KEDALUWARSA`) atau jika token mati (`KEDALUWARSA` / `UNAUTHORIZED`).
  - Dilengkapi tombol langsung *"Buka Status Integrasi"* untuk memeriksa status token tanpa menunggu sync macet.
- [x] **Transparansi Status Rekonsiliasi untuk Jurnal Penutup**
  - Menghilangkan kepanikan status `PERLU_DICEK` saat uang sudah cocok.
  - Jika selisih nominal Rp0 tetapi jurnal penutup (`CL...`) belum ada, pesan status secara jelas menyatakan:
    *"Nominal cocok (selisih Rp0). Menunggu tim akuntansi membuat jurnal tutup buku akun 40001 di Olsera sebelum periode dapat dikunci."*

---

## 3. Sisa yang Menunggu Pihak Eksternal (Pending Ribka & Tim)

- [x] **Tutup Buku Oktober di Olsera (Tim Akuntansi Ribka):** (dinyatakan aman oleh pemilik, 4 Des 2026)
  - Membuat jurnal penutup (nomor transaksi berawalan `CL...`) untuk akun 40001 di Olsera.
  - Setelah dibuat, cron AYOSERA akan menariknya otomatis dan tombol **Kunci Periode** Oktober bisa diaktifkan.
- [x] **Konfirmasi Angka Final ke Ribka:** (dinyatakan aman oleh pemilik, 4 Des 2026)
  - Court No 3: Rp37.262.000 (Rp37.812.000 kotor − add-on raket Rp550.000, sudah mencakup 2 booking baru +Rp198.000).
  - Padel: Total 4 court AYOSERA (Rp166.701.500) sudah persis sama dengan jurnal Olsera. Penyesuaian ada di file Excel Ribka.
  - Sewa Raket: Rp14.010.000 (sesuai Olsera).
- [ ] **Update `.env.local` di Laptop Developer (Opsional):**
  - Salin token baru dari Vercel ke variabel `OLSERA_INTERNAL_TOKEN` di `.env.local` jika ingin menjalankan sync keuangan langsung dari laptop.

---

## 3b. Pengecekan 4 Desember 2026

- [x] **Perpanjang token Olsera sebelum ±9 Des 2026 (Pemilik):** `OLSERA_INTERNAL_TOKEN` diganti pemilik 10 Des 14:59 WIB (token terbit 10 Des 14:37, habis 9 Jan 2027) + Redeploy production `dpl_BBNPcMz3` READY (commit 3245cec, kode lama). Bukti sync keuangan berhasil belum dicek: cron-job.org jalan tiap :45; log Vercel gagal dimuat saat dicek. AYO_WEBHOOK_SECRET tidak ada di Vercel.
  - [x] Perpanjangan otomatis sebelum ±9 Jan 2027 sudah aktif (22 Des 2026 — diverifikasi live).
- [x] ~~Dugaan penjadwal mati~~ KELIRU (10 Des): job cron-job.org folder AYOLAH semua aktif, jadwalnya kini beberapa jam sekali (Financial `10 */6`, Revenue Recheck :45 tiap 8 jam, Sales :20 tiap 8 jam, Inventory 00:30/12:30, Sync AYO :35 tiap 6 jam). Catatan lama "sales tiap 10 menit / financial :45" sudah usang.
  - Bukti token baru jalan: uji coba job Financial 10 Des 15:57 WIB (setelah redeploy) = 200, periode 2026-12 maju dari 77 ke 82 akun (ledger-details). Run 12:10 sebelumnya juga sukses (token lama belum habis saat itu).
  - [x] Sync AYO timeout 30 s: commit `8d7d7b8` (10 Des) membalas setelah tarikan booking utama, backlog + payment events lanjut lewat `after()` dalam maxDuration 60 s. Uji regresi di `lib/workflow-hardening-regression.test.ts`.
  - [x] Push selesai 10 Des: `7570f59` + `9cf35c6` (deploy READY 9cf35c6) lalu `8d7d7b8`, via token gh akun `monauli` per perintah (atas permintaan pemilik).
  - Token di Vercel terakhir diganti 9 Nov 2026 11:33 WIB, masa berlaku 30 hari, jadi perkiraan habis ±9 Des pagi/siang. Per 4 Des sync keuangan masih berhasil (terakhir 06:10 WIB).
  - Token ditandai "Sensitive" di Vercel sehingga tidak bisa ditarik untuk dibaca tanggal pastinya; lihat banner/halaman Status Integrasi.
  - 9 Des 2026 (Claude, lewat Chrome): token baru tersedia di `localStorage.olsbo_token` dasbor `dashboardv2.olsera.co.id` (akun Demonte/Asisten Supervisor, terbit 9 Des 18:06 WIB, habis 8 Jan 2027). Uji baca `account/list` Nov 2026 = HTTP 200, 37 akun. Objek yang sama juga memuat `refresh_token`.
  - 10 Des 2026: Olsera di Chrome sudah memegang akses yang lebih baru (terbit 10 Des 14:37 WIB, habis 9 Jan 2027); pakai yang ini. Vercel di Chrome sekarang dalam posisi keluar (belum login akun mana pun). Push masih 403 (`zhoumaster8-cyber`).
  - Belum terpasang: Vercel di Chrome masuk sebagai akun `dowatech89` (tim `dowa1`, tanpa proyek AYOSERA). Pemilik perlu masuk ke akun Vercel pemilik proyek, mengganti `OLSERA_INTERNAL_TOKEN`, lalu Redeploy. Agen tidak boleh mengetik/menempel token ke kolom isian.
- [x] **Rekonsiliasi November 2026 Cocok 100% (Selisih Rp0 — diverifikasi live 22 Des 2026):**
  - Setelah penarikan ulang `revenue-recheck` tuntas 86/86 akun (8 akun berubah), angka AYO **Rp187.415.000** (1.208 transaksi) vs Olsera **Rp187.415.000** → **Selisih Rp0 (Cocok)**.
  - Status di layar hanya menunggu tim akuntansi membuat jurnal tutup buku akun 40001 di Olsera sebelum periode dapat dikunci (sama seperti Juli, Agustus, dan Oktober).

---

## 4. Backlog Pencegahan Lanjutan & Hardening (Diperbarui 8 Desember 2026)

- [x] **Perbaikan selisih Rp1 Export Excel Olsera (kasus Grip Ribka & seluruh item/kategori):**
  - Pembulatan Rupiah per item (`roundIdr`) diterapkan di `lib/olsera-category-export.ts`, `lib/olsera-item-export.ts` (termasuk pesanan multi-item agar identik Rp0 antar-ekspor), dan `lib/olsera-export.ts` (+ `fullCalcOnLoad`) tanpa mengubah data mentah MongoDB. Terverifikasi lewat regression test angka persis Ribka (`13,542 + 9,167 = 22,709` dan Laba `16,458 + 15,833 = 32,291`).
- [x] **Perbaikan selisih Rp30.000 Export Omset Kategori (kasus Sewa Raket Standar tgl 27 Nov Ribka) & pencegahan kebocoran lintas bulan:**
  - Akar masalah: `STANDARD_RACKET_OVERLAP_CORRECTIONS` (`2026-09-27 => 30.000`) di `lib/omset-kategori-export.ts` sebelumnya diindeks hanya lewat tanggal hari (`slice(8, 10)`) tanpa filter bulan `YYYY-MM`, sehingga mengurangi Rp30.000 pada tanggal 27 di setiap bulan (Okt, Nov, Des, dst.).
  - Diperbaiki dengan filter koreksi per bulan (`standardRacketOverlapCorrectionsForMonth`), validasi tanggal ISO + bulan target (`monthDayIndex`), pencocokan koreksi overlap per tanggal penuh `YYYY-MM-DD`, serta penjagaan lintas bulan serupa pada `lib/olsera-labers-export.ts`, `lib/omzet-export.ts`, dan `lib/olsera-inventory-monthly-core.ts` beserta unit test regresi (tanpa mengubah data DB).
- [x] **Sistem Pembaruan Otomatis Akses Laporan Keuangan Olsera (Backend + API + Cron):**
  - Ditemukan endpoint resmi Laravel Passport OAuth2 `/oauth/token` di `permissions-api-dash.olsera.co.id` (tanpa CAPTCHA/OTP).
  - Dibangun penyimpanan token terenkripsi AES-256-GCM di MongoDB (`lib/olsera-financial-token.ts`), auto-renew (`refresh_token` -> fallback `password`), retry otomatis 1x saat HTTP 401 dengan prioritas token DB baru (`lib/olsera-financial-client.ts`), endpoint supervisor `GET/POST /api/olsera/financial/token`, serta cron proaktif `GET /api/cron/olsera/token-refresh` (termasuk perpanjangan dini saat 401 & pantau kesegaran 5 jalur) + notifikasi Telegram/Webhook (`lib/alert-notifier.ts`).
  - Status token di Dashboard, Private Integration Monitor, dan Audit Mingguan diselaraskan dengan token aktif DB terenkripsi.
  - [x] **Aktivasi Pembaruan Otomatis di Vercel + Jadwal Harian Cloud (Selesai & Terverifikasi Live 22 Des 2026):** ketiga variabel Vercel Production (`OLSERA_INTERNAL_OAUTH_CLIENT_ID`, `OLSERA_INTERNAL_OAUTH_CLIENT_SECRET`, `OLSERA_INTERNAL_REFRESH_TOKEN`) tersimpan dan redeploy produksi (`ayosera-l0m0qiquz`, `https://ayosera.vercel.app`) **Ready**. Jadwal harian otomatis pukul **07:00 WIB** diaktifkan via GitHub Actions (`Scheduled Sync & Token Auto-Renewal`, secrets `AYOSERA_APP_URL` + `CRON_SECRET` di `monauli/ayosera`). Uji coba live run `51030534259` lulus **HTTP 200** (`success: true`, `autoRenewConfigured: true`, `autoRenewModes: ["refresh_token"]`, masa aktif saat ini hingga `2027-01-09` / sisa 18 hari; otomatis perpanjang saat sisa ≤ 5 hari atau saat 401). Penarikan Laporan Keuangan Olsera periode `2026-12` juga dituntaskan (6 step, `86/86` akun, `completed: true`) dan verifikasi ulang kesehatan koneksi menunjukkan seluruh 5/5 jalur sehat (`degradedModules: []`, `staleModules: []`). Catatan kecil: audit perbandingan 30 hari sekaligus (`POST /api/cron/integration-audit`) masih kena `HTTP 502 SOURCE_INCOMPLETE` (~50 detik) — tidak memengaruhi sinkronisasi harian, bisa diperkecil rentangnya (mis. 7 hari) di sesi terpisah bila pemilik menghendaki perubahan kode.
- [x] **Hardening Keamanan, Monitoring, Integritas Data & Lock (Temuan Audit 8 Des 2026):**
  - Pendaftaran/login publik `/api/auth/sign-up/*` & `/api/auth/sign-in/*` ditutup (403, termasuk normalisasi percent-encoding & double-slash); `/api/users` & backfill AYO wajib supervisor; reservasi/lapangan wajib guard modul; password hardcode `ChangeMe123!` dihapus; verifikasi HMAC webhook AYO ditambahkan; 3 celah kritis npm (`next`, `better-auth`, `cross-spawn`) ditutup.
  - Seluruh 6 cron aktif mengembalikan HTTP 503/502 secara bawaan saat gagal; 401 `connection-expired` di financial cron kini mencatat `safeErrorCode: "AUTH"` & `status: "connection-expired"` sehingga Connection Health dan banner Dashboard aktif; deteksi jadwal mati (`SINKRONISASI_MACET`) ditambahkan ke `lib/connection-health.ts`; bug MongoDB code-40 `occurrenceCount` diperbaiki; celah kunci periode (financial cron/step, addon import, tanggal 1 cron harian, dan overlap 7 hari payment events) ditutup; race E11000 & empty `bulkWrite([])` (termasuk `repairOlsera`) diperbaiki; lock Open API & Financial dipisah + lock dipasang di legacy `/api/cron/olsera-sync`; total **87 suite** lulus + build produksi bersih.
- [x] **Temuan cek ulang Claude (8 Des 2026) atas paket Antigravity `7570f59` (sudah live 10 Des):**
  - Uji 87 suite lulus + `tsc` bersih (diverifikasi ulang). Login admin tetap aman (halaman login memakai `/api/auth/login`, bukan `/api/auth/sign-in`).
  - [x] Risiko webhook AYO diperbaiki di commit `9cf35c6` (9 Des): tanda tangan `invalid` hanya ditolak saat `AYO_WEBHOOK_VERIFY_SIGNATURE=true`; uji regresi baru di `lib/workflow-hardening-regression.test.ts` (gagal tanpa fix, lulus dengan fix).
  - [ ] **Celah lama webhook AYO (belum tertutup, keputusan pemilik):** webhook langsung menulis booking (`syncBookingItems`), dan selama mode ketat mati, kiriman tanpa tanda tangan tetap diterima. Kondisi ini sama dengan produksi sejak sebelum 8 Des. Menolak `invalid` saja tidak melindungi karena pengirim palsu cukup tidak mengirim header. Penutup sebenarnya: minta skema tanda tangan resmi ke AYO, cocokkan dengan header yang tercatat di log webhook, lalu set `AYO_WEBHOOK_VERIFY_SIGNATURE=true`. Alternatif: karantina payload tanpa tanda tangan dan biarkan sync terjadwal yang menulis data.
  - Celah: perpanjangan otomatis token Olsera butuh `OLSERA_INTERNAL_OAUTH_CLIENT_ID` + `CLIENT_SECRET` (selain akun/refresh token); sumber nilai ini belum dicatat dan alurnya belum pernah dicoba ke server Olsera asli. Jadwal harian juga belum ada (`vercel.json` tanpa crons; workflow GitHub butuh secrets).
- [x] **Celah impor add-on raket (temuan review keamanan 10 Des):** kunci periode kini dicek untuk semua baris (termasuk nilai 0) dari tanggal berkas + tanggal booking tersimpan + tanggal add-on lama; baris tanpa tanggal ditolak (`addonImportLockPeriods`, commit `8d7d7b8`).
- [x] **Perbaikan Penyelarasan Reschedule & Hapus Data Hantu AYO (24 Des 2026 — sudah live di produksi `https://ayosera.vercel.app`):**
  - Akar masalah kasus 4 booking Resti Lestari (`BK/2428/261223/0010917..0010920`): di-reschedule dari `2026-12-23` ke `2026-12-30` (Court 1 & 2 jam 19:00–21:00), AYO tidak mengirim webhook reschedule, dan sync harian sebelumnya tidak merekonsiliasi booking lama yang hilang dari tanggal asalnya.
  - Data Desember 2026 sudah dirapikan di MongoDB dan diverifikasi langsung di server (`2026-12-23` kini 35 transaksi aktif / Rp6.128.000, 0 sisa Resti `0010917..20`; keempatnya sudah rapi di `2026-12-30` dengan label `rescheduled`).
  - Perbaikan kode permanen live di produksi: rekonsiliasi otomatis booking hilang per hari dengan bounded concurrency ≤ 3 (`lib/production-sync.ts`, limit 500), rotasi 14 hari ke depan (`lib/backlog-sync.ts`, `app/api/cron/sync/route.ts`), pembersihan payment events basi saat reschedule/batal tanpa menimpa metrik ringkasan rolling saat backfill (`lib/ayo-payment-events-auto-sync.ts`), filter batal termasuk booking lintas tanggal di rekonsiliasi court (`lib/reconciliation-court-revenue-source.ts`), penjagaan fail-closed kunci periode lintas bulan termasuk trim spasi, filter satu-sisi `/api/sync`, dan webhook AYO (`lib/booking-sync.ts`, `app/api/sync/route.ts`, `app/api/webhooks/ayo/route.ts`), serta pelacakan pindah jadwal + ganti lapangan sekaligus.
  - Verifikasi lengkap lulus: 88/88 suite uji + `tsc --noEmit` + ESLint (0 error) + `next build` + uji live `GET /api/cron/sync` di produksi (**HTTP 200**, total `after()` termasuk `paymentEvents` + `backlog` + `upcoming` selesai di bawah batas 60 dtk, 0 error) + 5/5 modul koneksi `TERHUBUNG` (`degradedModules: []`).
- [x] **Konsolidasi Seluruh Jadwal Cron AYOSERA ke GitHub Actions (26 Des 2026):**
  - Atas keputusan pemilik, seluruh 7 jadwal AYOSERA (`token-refresh`, `olsera-inventory`, `ayo-sync`, `olsera-sales`, `olsera-financial`, `olsera-revenue-recheck`, `integration-audit`) dipusatkan ke `.github/workflows/scheduled-sync.yml` (batas timeout 5 menit, tanpa batas menit pada repo publik) dan seluruh 5 jadwal AYOSERA di folder `AYOLAH` `cron-job.org` dinonaktifkan (disimpan mati sebagai cadangan dingin; jadwal non-AYOSERA tidak disentuh).
  - Diverifikasi 0 duplikat data pada koleksi stok (`olsera_inventory_products`, `olsera_inventory_snapshots`, `olsera_inventory_movements`), penjualan (`olsera_order_items`), dan booking (`bookings`) untuk periode 22–26 Des 2026.
- [x] **Penonaktifan 3 Akun Tidak Aktif, Pengamanan Akun, Hijaukan CI & Optimasi Jadwal Olsera (26 Des 2026):**
  - `ariamp@gmail.com`, `syela@ayo.com`, dan `direksi@gmail.com` dikeluarkan dari `SUPERVISOR_EMAILS` (`lib/app-modules.ts`), diturunkan menjadi `role: "user"`, `allowedModules: []`, `disabled: true`, dan seluruh sesinya dicabut; 4 akun lainnya tetap aktif.
  - `lib/users.ts` dan `app/api/users/[id]/route.ts` diselaraskan memakai `resolveAppRole()`; celah reset password antar-supervisor di `app/api/users/[id]/reset-password/route.ts` & `PATCH /api/users/[id]` ditutup (`403`); tombol **Ganti Kata Sandi** untuk akun sendiri serta pilihan modul **Mapping** ditambahkan di `components/users-panel.tsx`; `readiness` & `write-preview` rekonsiliasi diperketat ke `requireModule("rekonsiliasi")`.
  - CI GitHub & keamanan paket diperbaiki: `lib/mapping-parser.test.ts` melewati 2 fixture PDF lokal `tmp/` saat dijalankan di CI; `npm audit fix` + override `sharp@0.35.6` menutup 1 celah kritis (`mongodb`) dan menurunkan kerentanan high dari 12 → 8 (selaras baseline `ci.yml`).
  - Optimasi jadwal GitHub Actions & hilangkan peringatan palsu: `FINANCIAL_INVOCATION_TIME_BUDGET_MS` dinaikkan ke 150 dtk, `MAX_STEPS_PER_REQUEST` ke 25, `REVENUE_RECHECK_SLOTS_PER_INVOCATION` ke 25, `RUNNING_STALE_THRESHOLD_MS` ke 16 jam; `getOlseraSalesHealth` membaca `olsera_sync_state.updatedAt`; `token-refresh` tidak memicu stale palsu saat sync keuangan aktif berjalan; `integration-audit` diringankan dari 30 hari ke 7 hari; `scheduled-sync.yml` menjauhkan spasi lock & menangani HTTP 409 dengan aman.
- [ ] **Permohonan resmi Open API Laporan Keuangan ke Olsera (Jangka Panjang):** tetap ajukan ke pihak Olsera agar ke depan memakai `app_id` & `secret_key` resmi.
