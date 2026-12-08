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

- [ ] **Perpanjang token Olsera sebelum ±9 Des 2026 (Pemilik):**
  - Token di Vercel terakhir diganti 9 Nov 2026 11:33 WIB, masa berlaku 30 hari, jadi perkiraan habis ±9 Des pagi/siang. Per 4 Des sync keuangan masih berhasil (terakhir 06:10 WIB).
  - Token ditandai "Sensitive" di Vercel sehingga tidak bisa ditarik untuk dibaca tanggal pastinya; lihat banner/halaman Status Integrasi.
- [ ] **Rekonsiliasi November (menunggu tutup buku akuntansi):**
  - AYO Rp184.478.000 vs Olsera Rp172.745.000 → selisih −Rp11.733.000 (Court −9.493.000, Pickleball −2.240.000).
  - Penyebab utama: jurnal pendapatan Olsera baru sampai tgl 26 Nov. Pendapatan AYO 27–30 Nov (±Court Rp15,2jt + Pickle Rp5,4jt) belum dijurnal (di Oktober dibuat "Accrued Pendapatan Tgl 29 s/d 31" tgl 2 Nov).
  - Belum ada juga: jurnal pindah Pickleball ke hutang (40004→21003), jurnal pemindahan pembayaran di muka (mis. SPM Rp2.010.000 untuk main 4 & 11 Des tercatat di Nov), jurnal penutup CL.
  - Data Olsera November di sistem terakhir terbaca lengkap 2 Des 12:10 WIB; putaran baca ulang sedang berjalan (akun 40001 belum terbaca ulang).
  - Cek ulang setelah tim Ribka input jurnal akhir November.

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
  - [ ] **Aktivasi di Vercel (Pemilik):** isi variabel `OLSERA_INTERNAL_OAUTH_CLIENT_ID`, `OLSERA_INTERNAL_OAUTH_CLIENT_SECRET`, dan `OLSERA_INTERNAL_REFRESH_TOKEN` (atau akun lihat-laporan `OLSERA_INTERNAL_USERNAME` + `OLSERA_INTERNAL_PASSWORD`) di Vercel Environment Variables, lalu jadwalkan `/api/cron/olsera/token-refresh` (atau isi GitHub Secrets `AYOSERA_APP_URL` + `CRON_SECRET` untuk mengaktifkan `.github/workflows/scheduled-sync.yml`).
- [x] **Hardening Keamanan, Monitoring, Integritas Data & Lock (Temuan Audit 8 Des 2026):**
  - Pendaftaran/login publik `/api/auth/sign-up/*` & `/api/auth/sign-in/*` ditutup (403, termasuk normalisasi percent-encoding & double-slash); `/api/users` & backfill AYO wajib supervisor; reservasi/lapangan wajib guard modul; password hardcode `ChangeMe123!` dihapus; verifikasi HMAC webhook AYO ditambahkan; 3 celah kritis npm (`next`, `better-auth`, `cross-spawn`) ditutup.
  - Seluruh 6 cron aktif mengembalikan HTTP 503/502 secara bawaan saat gagal; 401 `connection-expired` di financial cron kini mencatat `safeErrorCode: "AUTH"` & `status: "connection-expired"` sehingga Connection Health dan banner Dashboard aktif; deteksi jadwal mati (`SINKRONISASI_MACET`) ditambahkan ke `lib/connection-health.ts`; bug MongoDB code-40 `occurrenceCount` diperbaiki; celah kunci periode (financial cron/step, addon import, tanggal 1 cron harian, dan overlap 7 hari payment events) ditutup; race E11000 & empty `bulkWrite([])` (termasuk `repairOlsera`) diperbaiki; lock Open API & Financial dipisah + lock dipasang di legacy `/api/cron/olsera-sync`; total **87 suite** lulus + build produksi bersih.
- [ ] **Permohonan resmi Open API Laporan Keuangan ke Olsera (Jangka Panjang):** tetap ajukan ke pihak Olsera agar ke depan memakai `app_id` & `secret_key` resmi.
