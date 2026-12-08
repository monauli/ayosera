# Project Memory: AYOSERA

## Architecture & Integration
- Next.js 15, Node >=22, TypeScript, MongoDB Atlas.
- AYO API: bookings & payment events auto-synced via cron.
- Olsera API: Open API (`app_id`/`secret`) for sales/inventory; internal API (`permissions-api-dash.olsera.co.id`) for financial via Laravel Passport OAuth2 JWT (30-day TTL).
- Single Source of Truth: mirror AYO & Olsera as-is; never patch manual Excel client adjustments into DB.

## Sync, Locks & Excel Exports
- Olsera locks split: `"olsera-sync"` (Open API `sales`/`inventory`, incl. `/api/cron/olsera-sync`) vs `"olsera-sync-financial"` (Financial).
- Sales Excel (`olsera-category-export.ts`, `olsera-item-export.ts`, `olsera-export.ts`) round per-item Rupiah via `roundIdr()` so rows, multi-item orders, and `SUM` match Rp 0 without mutating DB.
- Monthly exports (`omset-kategori-export.ts`, `olsera-labers-export.ts`, `omzet-export.ts`, `olsera-inventory-monthly-core.ts`) enforce `YYYY-MM-DD` + target `YYYY-MM` (`monthDayIndex`, `standardRacketOverlapCorrectionsForMonth`) so `2026-09-27` (-Rp30k) never leaks into day 27 of other months.
- Period locks guard manual sync, financial cron/step, addon import, month-boundary daily crons, and 7-day AYO payment overlap.
- All 6 cron routes return HTTP 503/502 on failure; `lib/connection-health.ts` detects dead schedules (`SINKRONISASI_MACET`: >48h daily, >7d financial) and `AUTH`/`connection-expired`.

## Olsera Token Auto-Renewal & Security
- `/oauth/token` at `permissions-api-dash.olsera.co.id` (no CAPTCHA/OTP) supports `refresh_token`/`password`. `lib/olsera-financial-token.ts` stores AES-256-GCM tokens in `olsera_internal_credentials`, falls back to `OLSERA_INTERNAL_TOKEN`, auto-renews at `<=5`d or on 401 (`preferDb: true`).
- Supervisor API: `/api/olsera/financial/token`; cron: `/api/cron/olsera/token-refresh` + `scheduled-sync.yml` + `lib/alert-notifier.ts`.
- Auth signup/signin blocked (403, decoded/normalized); `/api/users` & AYO backfill require `requireSupervisor()`; 0 critical `npm audit`; 87 unit suites.
