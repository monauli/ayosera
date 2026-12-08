import { NextResponse } from "next/server";
import { requireModule } from "@/lib/auth";
import { buildBookingFilter } from "@/lib/booking-query";
import { mapStatus } from "@/lib/booking-mapper";
import { collections, type BookingDocument, withMongo } from "@/lib/mongodb";
import {
  getRacketAddonAmount,
  getTransactionAmount,
  isCancelledTransaction,
  isDisplayEligibleTransaction,
} from "@/lib/revenue";
import { NO_CACHE_HEADERS } from "@/lib/no-cache";
import { readActiveStagedPaymentEvents } from "@/lib/ayo-payment-event-staging";
import { isPaymentEventsReadEnabled } from "@/lib/ayo-payment-events-engine";
import { buildDashboardPaymentMetrics, dashboardPaymentAmountsByBooking } from "@/lib/dashboard-payment-metrics";
import { withCanonicalPaymentAmounts } from "@/lib/omzet-export";
import { aggregateBookingPayments, withBookingPaymentTotals } from "@/lib/booking-payment-aggregate";
import { loadRacketAddonAmounts, withImportedRacketAddonAmounts } from "@/lib/ayo-racket-addon-store";
import { classifyTokenHealth } from "@/lib/private-integration-monitor";
import { getActiveOlseraFinancialToken } from "@/lib/olsera-financial-token";
import { getAyoPaymentEventsHealth, getOlseraFinancialHealth } from "@/lib/connection-health";

/**
 * Analisis rule revenue dilakukan SEKALI per booking lalu dipakai ulang.
 * Sebelumnya isDisplayEligible/isCancelled/getRevenueAmount dipanggil terpisah
 * berkali-kali sehingga tiap booking di-traversal (deteksi internal/cancelled)
 * hingga 4-5x. Rule tetap identik: revenue = tampil & bukan cancelled.
 * Revenue Dashboard = sewa lapangan saja; add-on sewa raket hanya dilaporkan
 * di export Excel, jadi dikurangkan di sini.
 */
type AnalyzedBooking = { booking: BookingDocument; display: boolean; cancelled: boolean; revenue: number };

function analyzeBooking(booking: BookingDocument): AnalyzedBooking {
  const display = isDisplayEligibleTransaction(booking);
  const cancelled = isCancelledTransaction(booking);
  const revenue = display && !cancelled ? Math.max(0, getTransactionAmount(booking) - getRacketAddonAmount(booking)) : 0;
  return { booking, display, cancelled, revenue };
}

// Data dashboard selalu realtime: nonaktifkan cache Next.js/Vercel.
export const dynamic = "force-dynamic";
export const revalidate = 0;

function toIdrFull(value: number) {
  return new Intl.NumberFormat("id-ID", {
    style: "currency",
    currency: "IDR",
    maximumFractionDigits: 0,
  })
    .format(value)
    .replace(/\s/g, " ");
}

function todayJakarta() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Jakarta",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

export async function GET(request: Request) {
  const startedAt = Date.now();
  try {
    await requireModule("dasbor");
    const { searchParams } = new URL(request.url);
    const today = todayJakarta();
    const dashboardFilter = buildBookingFilter(searchParams);
    const courtOptionParams = new URLSearchParams(searchParams);
    courtOptionParams.delete("branch");
    const courtOptionFilter = buildBookingFilter(courtOptionParams);

    const data = await withMongo(async () => {
      const { bookings, syncLogs, fields, ayoPaymentEventStagingRuns, ayoPaymentEventStagingEvents, ayoPaymentEventActivation } = await collections();
      const [rawFilteredBookings, courtNames, rawTodayBookings, latestLogs, fieldCount] = await Promise.all([
        bookings.find(dashboardFilter).sort({ date: -1, start_time: -1 }).toArray(),
        // distinct jauh lebih ringan daripada menarik s.d. 5000 dokumen hanya untuk daftar lapangan.
        bookings.distinct("field_name", courtOptionFilter),
        bookings.find({ date: today }).sort({ start_time: 1 }).toArray(),
        syncLogs.find({}).sort({ startedAt: -1 }).limit(5).toArray(),
        fields.countDocuments({ status: "ACTIVE" }),
      ]);
      const racketAddonAmounts = await loadRacketAddonAmounts(
        rawFilteredBookings.concat(rawTodayBookings).map((booking) => booking.booking_id),
      );
      const filteredBookings = withImportedRacketAddonAmounts(rawFilteredBookings, racketAddonAmounts);
      const todayBookings = withImportedRacketAddonAmounts(rawTodayBookings, racketAddonAmounts);

      const explicitStart = searchParams.get("date") || searchParams.get("start_date");
      const explicitEnd = searchParams.get("date") || searchParams.get("end_date");
      const canUsePaymentEvents = Boolean(explicitStart && explicitEnd && !searchParams.get("status") && !searchParams.get("branch") && !searchParams.get("q"));
      // Koleksi lama ayo_payment_events tidak pernah menjadi sumber dashboard.
      // Hanya staging run aktif yang tervalidasi lengkap Juni+Juli yang boleh dipakai.
      // Fail closed during cleanup: a stale active pointer is never consulted
      // unless the server-only flag is explicitly enabled after approval.
      const validatedPaymentEvents = isPaymentEventsReadEnabled() && canUsePaymentEvents
        ? await readActiveStagedPaymentEvents(explicitStart!, explicitEnd!, { runs: ayoPaymentEventStagingRuns, events: ayoPaymentEventStagingEvents, activation: ayoPaymentEventActivation })
        : null;
      // "today" widgets (revenueToday, hourlyTransactions) always look at the
      // current Jakarta date regardless of the active filter, so their payment
      // events are fetched separately for that exact date.
      const todayPaymentEvents = isPaymentEventsReadEnabled()
        ? await readActiveStagedPaymentEvents(today, today, { runs: ayoPaymentEventStagingRuns, events: ayoPaymentEventStagingEvents, activation: ayoPaymentEventActivation })
        : null;

      // Booking lama tetap menjadi dataset semua widget status, lapangan,
      // sesi, dan customer. Nominal per-booking (revenue/omzet) di-overlay ke
      // total payment event yang tervalidasi bila tersedia — booking tanpa
      // payment event yang cocok tetap memakai bookings.total_price sebagai
      // fallback (lihat lib/booking-payment-aggregate.ts), supaya booking
      // dengan >1 payment event (split/bertahap) tidak lagi kehilangan
      // payment sebelumnya di baris detail Dashboard.
      const filteredBookingsWithPayments = validatedPaymentEvents
        ? withBookingPaymentTotals(filteredBookings, aggregateBookingPayments(validatedPaymentEvents.events))
        : filteredBookings;
      const todayBookingsWithPayments = todayPaymentEvents
        ? withBookingPaymentTotals(todayBookings, aggregateBookingPayments(todayPaymentEvents.events))
        : todayBookings;

      const analyzedFiltered = filteredBookingsWithPayments.map(analyzeBooking);
      const displayFiltered = analyzedFiltered.filter((item) => item.display);
      const revenueEligible = displayFiltered.filter((item) => !item.cancelled);
      const revenueFiltered = displayFiltered.reduce((sum, item) => sum + item.revenue, 0);
      // Card must count/sum the same unit as Court Performance: one
      // transaction per booking, excluding cancelled bookings (see
      // lib/dashboard-payment-metrics.ts buildDashboardPaymentMetrics).
      // cancelledBookingIds reuses the cancelled flag already computed above
      // instead of re-deriving it.
      const cancelledBookingIds = new Set(
        analyzedFiltered.filter((item) => item.cancelled).map((item) => item.booking.booking_id),
      );
      const paymentMetrics = buildDashboardPaymentMetrics({
        bookingTotal: displayFiltered.length,
        fallbackTransactions: revenueEligible.length,
        fallbackRevenue: revenueFiltered,
        paymentEvents: validatedPaymentEvents?.events ?? null,
        cancelledBookingIds,
        racketAddonByBooking: new Map(displayFiltered.map((item) => [item.booking.booking_id, getRacketAddonAmount(item.booking)])),
      });

      const analyzedToday = todayBookingsWithPayments.map(analyzeBooking);
      const displayToday = analyzedToday.filter((item) => item.display);
      const revenueToday = displayToday.reduce((sum, item) => sum + item.revenue, 0);

      const hourly = Array.from({ length: 16 }, (_, index) => {
        const hour = String(index + 6).padStart(2, "0");
        const inHour = displayToday.filter((item) => item.booking.start_time?.startsWith(hour));
        return {
          time: `${hour}:00`,
          transactions: inHour.length,
          revenue: Math.round(inHour.reduce((sum, item) => sum + item.revenue, 0) / 1_000_000),
        };
      });

      // Court Performance harus memakai nominal yang sama dengan total utama Dashboard
      // (payment-event AYO tervalidasi), bukan bookings.total_price, supaya keduanya
      // tidak pernah berbeda lagi. Metadata (court, tanggal, status) tetap dari booking;
      // reuse helper yang sama dipakai Export Omzet Bulanan/Kategori.
      const courtEligibleBookings = validatedPaymentEvents
        ? withCanonicalPaymentAmounts(revenueEligible.map((item) => item.booking), dashboardPaymentAmountsByBooking(validatedPaymentEvents.events))
        : revenueEligible.map((item) => item.booking);

      const services = Object.values(
        courtEligibleBookings.reduce<Record<string, { name: string; branch: string; revenueValue: number; revenue: string; count: number; progress: number }>>(
          (acc, booking) => {
            const name = booking.field_name;
            acc[name] ||= { name, branch: name, revenueValue: 0, revenue: "Rp 0", count: 0, progress: 0 };
            acc[name].revenueValue += Math.max(0, booking.total_price - getRacketAddonAmount(booking));
            acc[name].count += 1;
            return acc;
          },
          {},
        ),
      )
        .sort((a, b) => b.revenueValue - a.revenueValue)
        .slice(0, 6);

      const topRevenue = services[0]?.revenueValue || 1;
      const topServices = services.map((service) => ({
        ...service,
        revenue: toIdrFull(service.revenueValue),
        progress: Math.max(8, Math.round((service.revenueValue / topRevenue) * 100)),
      }));

      // "Reservation"/"AYO Order" merepresentasikan booking yang BELUM dibayar (belum
      // final, belum cancelled) — bukan sekadar label kanal booking_source, supaya
      // booking lama yang sudah SUCCESS/FINISHED tidak nyangkut selamanya di kategori
      // ini. Kelima kategori di bawah saling eksklusif (partition dari displayFiltered)
      // agar totalnya selalu sama dengan jumlah booking pada filter aktif.
      const isFinalStatus = (item: AnalyzedBooking) => mapStatus(item.booking.status) === "Completed";
      const isPendingStatus = (item: AnalyzedBooking) => mapStatus(item.booking.status) === "Pending";
      const isUnpaid = (item: AnalyzedBooking) => !item.cancelled && !isFinalStatus(item) && !isPendingStatus(item);

      // value = RAW COUNT booking (bukan persentase) — sengaja, supaya konversi ke
      // persentase HANYA terjadi sekali, di frontend (app/page.tsx), saat dirender.
      // Mengirim persentase yang sudah dibulatkan di sini lalu dibulatkan LAGI di
      // frontend (allocateIntegerCounts) menghasilkan pembulatan ganda yang membuat
      // angka tampilan meleset dari data asli (mis. Cancelled 175 tampil jadi 169).
      const paymentBreakdown = [
        { name: "Reservation", value: displayFiltered.filter((item) => isUnpaid(item) && item.booking.booking_source === "reservation").length, color: "#ec4899" },
        { name: "AYO Order", value: displayFiltered.filter((item) => isUnpaid(item) && item.booking.booking_source === "order").length, color: "#f9a8c2" },
        { name: "Pending", value: displayFiltered.filter((item) => !item.cancelled && isPendingStatus(item)).length, color: "#f59e0b" },
        { name: "Cancelled", value: displayFiltered.filter((item) => item.cancelled).length, color: "#e11d48" },
        { name: "Completed", value: displayFiltered.filter((item) => !item.cancelled && isFinalStatus(item)).length, color: "#10b981" },
      ];

      return {
        metrics: {
          totalTransactions: paymentMetrics.totalTransactions,
          revenueToday: toIdrFull(revenueToday),
          revenueMonth: toIdrFull(paymentMetrics.revenueMonth),
          bookingTotal: paymentMetrics.bookingTotal,
          activeCustomers: new Set(
            displayFiltered.map((item) => item.booking.booker_phone || item.booking.booker_email || item.booking.booker_name),
          ).size,
        },
        hourlyTransactions: hourly,
        topServices,
        paymentBreakdown,
        revenueTrend: Array.from({ length: 6 }, (_, index) => {
          const day = (index + 1) * 4;
          const amount = displayFiltered
            .filter((item) => Number(item.booking.date.slice(8, 10)) <= day)
            .reduce((sum, item) => sum + item.revenue, 0);
          return { day: String(day).padStart(2, "0"), amount: Math.round(amount / 1_000_000) };
        }),
        occupancy: Object.values(
          todayBookings.reduce<Record<string, { branch: string; count: number }>>((acc, booking) => {
            const court = booking.field_name;
            acc[court] ||= { branch: court, count: 0 };
            acc[court].count += 1;
            return acc;
          }, {}),
        ).map((item) => ({
          branch: item.branch,
          rate: fieldCount ? Math.min(98, Math.round((item.count / (fieldCount * 8)) * 100)) : 0,
        })),
        syncEvents: latestLogs.map((log) => ({
          label: log.status === "failed" ? "Sinkronisasi gagal" : "Sinkronisasi selesai",
          detail: log.errorMessage || log.message || `${log.recordsProcessed} data diproses`,
          time: log.finishedAt.toISOString(),
          tone: log.status === "failed" ? "text-rose-600" : "text-teal-600",
        })),
        branchOptions: courtNames
          .filter((name): name is string => Boolean(name))
          .sort((a, b) => a.localeCompare(b))
          .map((name) => ({ label: name, value: name })),
        tokenWarning: await (async () => {
          const [activeOlsera, finHealth, ayoPayHealth] = await Promise.all([
            getActiveOlseraFinancialToken({ allowAutoRenew: false }).catch(() => null),
            getOlseraFinancialHealth().catch(() => null),
            getAyoPaymentEventsHealth().catch(() => null),
          ]);
          const finAttemptAt = finHealth?.lastAttemptAt ? new Date(finHealth.lastAttemptAt).getTime() : 0;
          const renewedAfterFailure = Boolean(activeOlsera?.renewedAt && activeOlsera.renewedAt.getTime() > finAttemptAt);
          const olseraLastError =
            !renewedAfterFailure && finHealth?.status === "BERMASALAH" && finHealth.issue === "AKSES_API_BERMASALAH"
              ? (finHealth.lastError ?? "401 Unauthorized")
              : null;
          const health = classifyTokenHealth(
            "olsera-bearer",
            activeOlsera?.token ?? process.env.OLSERA_INTERNAL_TOKEN,
            new Date(),
            finHealth?.lastSuccessfulSyncAt ? new Date(finHealth.lastSuccessfulSyncAt) : null,
            olseraLastError,
          );
          if (health.status === "AKAN_KEDALUWARSA" || health.status === "KEDALUWARSA" || health.status === "UNAUTHORIZED") {
            const expDateStr = health.expiresAt ? health.expiresAt.slice(0, 10) : "";
            return {
              hasWarning: true,
              status: health.status,
              remainingDays: health.remainingDays,
              expiresAt: health.expiresAt,
              message:
                health.status === "KEDALUWARSA"
                  ? `Akses Laporan Keuangan Olsera telah berakhir (${expDateStr}). Segera perbarui agar penarikan data keuangan tidak terhenti.`
                  : health.status === "UNAUTHORIZED"
                  ? "Akses Laporan Keuangan Olsera ditolak (Unauthorized). Segera perbarui akses Olsera."
                  : `Akses Laporan Keuangan Olsera akan berakhir dalam ${health.remainingDays} hari (${expDateStr}). Segera perbarui sebelum masa aktif habis.`,
            };
          }
          if (ayoPayHealth?.status === "BERMASALAH" && ayoPayHealth.issue === "AKSES_API_BERMASALAH") {
            return {
              hasWarning: true,
              status: "UNAUTHORIZED" as const,
              remainingDays: null,
              expiresAt: null,
              message: "Akses pembayaran AYO Mobile ditolak (Unauthorized). Segera perbarui akses AYO Mobile agar data pembayaran tetap masuk.",
            };
          }
          return null;
        })(),
        _meta: { processed: filteredBookings.length },
      };
    });

    console.log(`[dashboard-api] ${Date.now() - startedAt}ms, processed ${data._meta.processed} bookings`);
    return NextResponse.json(data, { headers: NO_CACHE_HEADERS });
  } catch (error) {
    if (error instanceof Response) return error;
    console.error(error);
    return NextResponse.json({ error: "Unable to load dashboard" }, { status: 500, headers: NO_CACHE_HEADERS });
  }
}
