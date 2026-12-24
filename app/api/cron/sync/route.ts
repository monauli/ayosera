import { after, NextResponse } from "next/server";
import { logSyncFailure } from "@/lib/booking-sync";
import { syncProductionListBookings } from "@/lib/production-sync";
import { verifyCronSecret } from "@/lib/olsera-cron-auth";
import { maybeSyncAyoPaymentEvents } from "@/lib/ayo-payment-events-auto-sync";
import { ayoBacklogDates, ayoUpcomingDates } from "@/lib/backlog-sync";
import { collections, withMongo } from "@/lib/mongodb";
import { currentStoreId } from "@/lib/olsera-store-id";
import { getOmzetPeriodLock } from "@/lib/reconciliation-omzet-period-lock";
import { notifyOperationalAlertSafe } from "@/lib/alert-notifier";

export const runtime = "nodejs";
// Vercel Hobby membatasi durasi function hingga 60 detik, jadi cron menarik
// rentang kecil (kemarin -> hari ini) agar tidak timeout.
export const maxDuration = 60;

function formatJakartaDate(date: Date) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Jakarta",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

const CRON_DEFERRED_MAX_RECONCILE_LOOKUPS = 15;

/**
 * Re-pull one rotating slice of older dates (lib/backlog-sync.ts) so late
 * payments and price revisions on past bookings are picked up, both in
 * bookings and in the payment events that Dashboard/Rekonsiliasi read. The
 * rotation index is the number of scheduled runs so far; locked omzet periods
 * are skipped.
 */
async function syncAyoBacklog(today: string, runIndex: number) {
  const lockedPeriods = new Set<string>();
  for (const date of ayoBacklogDates(today, runIndex)) {
    const period = date.slice(0, 7);
    if ((await getOmzetPeriodLock(currentStoreId(), period))?.status === "locked") lockedPeriods.add(period);
  }
  const dates = ayoBacklogDates(today, runIndex).filter((date) => !lockedPeriods.has(date.slice(0, 7)));
  if (!dates.length) return { skipped: true, lockedPeriods: [...lockedPeriods] };
  const range = { start_date: dates[0], end_date: dates.at(-1)! };
  const result = await syncProductionListBookings({
    ...range,
    type: "backfill",
    maxReconcileLookups: CRON_DEFERRED_MAX_RECONCILE_LOOKUPS,
  });
  const paymentEvents = await maybeSyncAyoPaymentEvents({ forceWindow: { start: range.start_date, end: range.end_date } });
  return { range, inserted: result.inserted, updated: result.updated, reconciled: result.reconciled, error: result.error, paymentEvents };
}

/**
 * Re-pull one rotating slice of upcoming dates (`today + 1` .. `today + 14`)
 * so future bookings entered via webhook that get rescheduled or cancelled
 * before their original date arrives are reconciled promptly. Bookings only
 * (payment events staging only covers dates up to today).
 */
async function syncAyoUpcoming(today: string, runIndex: number) {
  const dates = ayoUpcomingDates(today, runIndex);
  if (!dates.length) return { skipped: true };
  const range = { start_date: dates[0], end_date: dates.at(-1)! };
  const result = await syncProductionListBookings({
    ...range,
    type: "backfill",
    maxReconcileLookups: CRON_DEFERRED_MAX_RECONCILE_LOOKUPS,
  });
  return { range, inserted: result.inserted, updated: result.updated, reconciled: result.reconciled, error: result.error };
}

/**
 * Endpoint cron untuk auto-sync transaksi AYO ke database.
 *
 * Dipanggil otomatis oleh Vercel Cron 1x sehari (lihat vercel.json, jadwal
 * `0 17 * * *` = 00:00 WIB). Vercel menyisipkan header
 * `Authorization: Bearer <CRON_SECRET>` bila env CRON_SECRET diset, jadi
 * endpoint ini tidak butuh sesi login admin.
 *
 * Karena cron jalan tepat saat hari baru dimulai (WIB), range yang ditarik =
 * kemarin s/d hari ini supaya transaksi hari yang baru selesai ikut tersinkron.
 * Sync manual dari dashboard tetap memakai /api/sync dan tidak terpengaruh.
 */
export async function GET(request: Request) {
  const startedAt = new Date();

  const auth = verifyCronSecret(request.headers.get("authorization"));
  if (!auth.ok) {
    return NextResponse.json({ success: false, mode: "cron", message: auth.message }, { status: auth.status });
  }

  const now = new Date();
  const yesterday = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  const yesterdayDate = formatJakartaDate(yesterday);
  const end_date = formatJakartaDate(now);

  // Pada pergantian bulan (tanggal 1), pastikan data "kemarin" yang termasuk
  // periode terkunci tidak ditulis ulang.
  let start_date = yesterdayDate;
  if (yesterdayDate.slice(0, 7) !== end_date.slice(0, 7)) {
    const yesterdayLocked = await getOmzetPeriodLock(currentStoreId(), yesterdayDate.slice(0, 7))
      .then((lock) => lock?.status === "locked")
      .catch(() => false);
    if (yesterdayLocked) start_date = end_date;
  }

  try {
    const result = await syncProductionListBookings({
      start_date,
      end_date,
      type: "scheduled",
      startedAt,
      logProgress: true,
    });
    const primaryFailed = result.error > 0;
    const overallSuccess = !primaryFailed;

    if (primaryFailed) {
      notifyOperationalAlertSafe({
        key: "cron-failed:ayo-sync",
        severity: "critical",
        title: "Cron Sinkronisasi AYO bermasalah",
        message: `Booking AYO error (${result.error} hari gagal) pada rentang ${start_date} s/d ${end_date}.`,
      });
    }

    // Payment Events rolling dijalankan PALING AWAL di after() agar sumber utama
    // Dashboard/Rekonsiliasi/Export tidak pernah kalah budget 60 detik oleh
    // rotasi backlog/upcoming; kegagalan tetap dicatat & dialertkan.
    after(async () => {
      const paymentEvents = await maybeSyncAyoPaymentEvents().catch((error) => ({ skipped: false, reason: "failed", error: error instanceof Error ? error.message.replace(/AYO_MOBILE_TOKEN\s*[=:]\s*[^\s&]+/gi, "AYO_MOBILE_TOKEN=[redacted]") : "failed" }));
      const runIndex = await withMongo(async () => (await collections()).syncLogs.countDocuments({ type: "scheduled" })).catch(() => 0);
      const backlog = await syncAyoBacklog(end_date, runIndex).catch((error) => ({ error: error instanceof Error ? error.message : "failed" }));
      const upcoming = await syncAyoUpcoming(end_date, runIndex).catch((error) => ({ error: error instanceof Error ? error.message : "failed" }));
      const paymentFailed = "reason" in paymentEvents && paymentEvents.reason === "failed";
      console.log("[cron:sync] deferred", JSON.stringify({ paymentEvents, backlog, upcoming }));
      if (paymentFailed) {
        notifyOperationalAlertSafe({
          key: "cron-failed:ayo-sync",
          severity: "warning",
          title: "Cron Sinkronisasi AYO bermasalah",
          message: `Payment Events AYO gagal pada rentang ${start_date} s/d ${end_date}.`,
        });
      }
    });

    return NextResponse.json(
      {
        success: overallSuccess,
        mode: "cron",
        message: result.message || (overallSuccess ? "Cron sync completed" : "Cron sync completed with errors"),
        range: { start_date, end_date },
        inserted: result.inserted,
        updated: result.updated,
        total: result.total_received,
        details: result,
        deferred: ["paymentEvents", "backlog", "upcoming"],
      },
      { status: overallSuccess ? 200 : 502 },
    );
  } catch (error) {
    await logSyncFailure({ type: "scheduled", startedAt, error });
    notifyOperationalAlertSafe({
      key: "cron-failed:ayo-sync:exception",
      severity: "critical",
      title: "Cron Sinkronisasi AYO gagal total",
      message: error instanceof Error ? error.message : "Scheduled sync failed",
    });
    console.error("[cron:sync] failed", error);
    return NextResponse.json(
      { success: false, mode: "cron", message: "Scheduled sync failed" },
      { status: 500 },
    );
  }
}
