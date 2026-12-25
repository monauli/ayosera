import { NextResponse } from "next/server";
import { verifyCronSecret } from "@/lib/olsera-cron-auth";
import { NO_CACHE_HEADERS } from "@/lib/no-cache";
import {
  autoRenewThresholdDays,
  getOlseraFinancialTokenMetadata,
  needsAutoRenewal,
  renewOlseraFinancialToken,
} from "@/lib/olsera-financial-token";
import { getConnectionHealthSummary } from "@/lib/connection-health";
import { sendOperationalAlert } from "@/lib/alert-notifier";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const DAILY_STALE_HOURS = 36;
const FINANCIAL_STALE_HOURS = 72;

/**
 * Cron pemeliharaan proaktif:
 * 1. Memperbarui token Laporan Keuangan Olsera secara otomatis sebelum habis masa aktifnya
 *    atau ketika terdeteksi penolakan dini (401 Unauthorized) pada kesehatan koneksi.
 * 2. Mengirim peringatan proaktif (Telegram / Webhook) bila token akan habis/gagal diperbarui
 *    atau ada jalur sinkronisasi yang bermasalah/mati melewati batas wajar.
 */
export async function GET(request: Request) {
  const auth = verifyCronSecret(request.headers.get("authorization"));
  if (!auth.ok) {
    return NextResponse.json({ success: false, message: auth.message }, { status: auth.status, headers: NO_CACHE_HEADERS });
  }

  const now = new Date();
  const thresholdDays = autoRenewThresholdDays();
  let [metadata, health] = await Promise.all([
    getOlseraFinancialTokenMetadata({ now }),
    getConnectionHealthSummary(now).catch(() => null),
  ]);
  let renewResult: Awaited<ReturnType<typeof renewOlseraFinancialToken>> | null = null;
  const alertsTriggered: string[] = [];

  const finHealth = health?.olsera.financial ?? null;
  const finAttemptMs = finHealth?.lastAttemptAt ? new Date(finHealth.lastAttemptAt).getTime() : 0;
  const lastRenewedMs = metadata.lastRenewedAt ? new Date(metadata.lastRenewedAt).getTime() : 0;
  const revokedEarly = Boolean(
    finHealth?.status === "BERMASALAH" &&
    finHealth.issue === "AKSES_API_BERMASALAH" &&
    finAttemptMs >= lastRenewedMs,
  );

  const expiresDate = metadata.expiresAt ? new Date(metadata.expiresAt) : null;
  if (!metadata.configured || needsAutoRenewal(expiresDate, now, thresholdDays) || revokedEarly) {
    renewResult = await renewOlseraFinancialToken({ force: revokedEarly, now });
    metadata = await getOlseraFinancialTokenMetadata({ now });

    if (!renewResult.ok) {
      const daysText = metadata.remainingDays === null ? "tidak diketahui" : metadata.remainingDays <= 0 ? "sudah habis" : `sisa ${metadata.remainingDays} hari`;
      const outcome = await sendOperationalAlert({
        key: `olsera-token-renew-failed:${revokedEarly || (metadata.remainingDays !== null && metadata.remainingDays <= 1) ? "urgent" : "warn"}`,
        severity: revokedEarly || (metadata.remainingDays !== null && metadata.remainingDays <= 1) ? "critical" : "warning",
        title: "Akses Laporan Keuangan Olsera perlu diperbarui",
        message: `Masa aktif akses Olsera ${daysText}${revokedEarly ? " (terdeteksi penolakan 401)" : ""}. Pembaruan otomatis belum berhasil: ${renewResult.error}`,
        cooldownMs: revokedEarly || (metadata.remainingDays !== null && metadata.remainingDays <= 1) ? 6 * 3_600_000 : 20 * 3_600_000,
      });
      if (outcome.sent) alertsTriggered.push("olsera-token-renew-failed");
    } else {
      const outcome = await sendOperationalAlert({
        key: `olsera-token-renewed:${metadata.expiresAt ?? "ok"}`,
        severity: "info",
        title: "Akses Laporan Keuangan Olsera diperbarui otomatis",
        message: `Akses baru berhasil dibuat otomatis (${renewResult.source}). Berlaku sampai ${metadata.expiresAt?.slice(0, 10) ?? "-"} (${metadata.remainingDays ?? "-"} hari).`,
        cooldownMs: 24 * 3_600_000,
      });
      if (outcome.sent) alertsTriggered.push("olsera-token-renewed");
    }
  } else if (metadata.remainingDays !== null && metadata.remainingDays <= 7) {
    const outcome = await sendOperationalAlert({
      key: `olsera-token-expiring:${metadata.remainingDays <= 3 ? "h3" : "h7"}`,
      severity: metadata.remainingDays <= 3 ? "warning" : "info",
      title: `Akses Laporan Keuangan Olsera sisa ${metadata.remainingDays} hari`,
      message: `Masa aktif akses Olsera berakhir pada ${metadata.expiresAt?.slice(0, 10) ?? "-"}. ${metadata.autoRenewConfigured ? "Sistem akan memperbarui otomatis saat sisa <= 5 hari." : "Pembaruan otomatis belum dikonfigurasi; siapkan pembaruan manual sebelum habis."}`,
      cooldownMs: 24 * 3_600_000,
    });
    if (outcome.sent) alertsTriggered.push("olsera-token-expiring");
  }

  // Pantau kesehatan & kesegaran seluruh 5 modul sinkronisasi berdasarkan lastSuccessfulSyncAt.
  if (!health) health = await getConnectionHealthSummary(now).catch(() => null);
  const degradedModules: string[] = [];
  const staleModules: string[] = [];
  if (health) {
    const allModules = [
      health.ayo.booking,
      health.ayo.paymentEvents,
      health.olsera.sales,
      health.olsera.inventory,
      health.olsera.financial,
    ];
    for (const mod of allModules) {
      if (mod.status === "BERMASALAH") {
        // Jangan laporkan 401 lama Olsera Financial bila baru saja berhasil diperbarui di run ini.
        if (mod.module === "olsera-financial" && mod.issue === "AKSES_API_BERMASALAH" && renewResult?.ok) continue;
        degradedModules.push(`${mod.label} (${mod.issue ?? "bermasalah"})`);
      } else if (mod.lastSuccessfulSyncAt) {
        const limitHours = mod.module === "olsera-financial" ? FINANCIAL_STALE_HOURS : DAILY_STALE_HOURS;
        // Untuk Olsera Financial yang sedang aktif berjalan bertahap (status TERHUBUNG, tanpa error),
        // gunakan timestamp aktivitas terbaru (lastAttemptAt) agar tidak memunculkan stale palsu.
        const freshAnchor =
          mod.module === "olsera-financial" && mod.status === "TERHUBUNG" && !mod.lastError && mod.lastAttemptAt
            ? new Date(Math.max(new Date(mod.lastSuccessfulSyncAt).getTime(), new Date(mod.lastAttemptAt).getTime()))
            : new Date(mod.lastSuccessfulSyncAt);
        const ageHours = (now.getTime() - freshAnchor.getTime()) / 3_600_000;
        if (ageHours > limitHours) {
          staleModules.push(`${mod.label} (sukses terakhir ${Math.floor(ageHours)} jam lalu)`);
        }
      }
    }

    if (degradedModules.length > 0 || staleModules.length > 0) {
      const parts: string[] = [];
      if (degradedModules.length) parts.push(`Bermasalah: ${degradedModules.join(", ")}`);
      if (staleModules.length) parts.push(`Jadwal tidak sukses melewati batas wajar: ${staleModules.join(", ")}`);
      const outcome = await sendOperationalAlert({
        key: `connection-health:${degradedModules.length ? "degraded" : "stale"}`,
        severity: degradedModules.length ? "critical" : "warning",
        title: "Gangguan Sinkronisasi AYOSERA",
        message: parts.join("\n"),
        cooldownMs: 6 * 3_600_000,
      });
      if (outcome.sent) alertsTriggered.push("connection-health");
    }
  }

  const failedRenew = Boolean(renewResult && !renewResult.ok && (revokedEarly || (metadata.remainingDays !== null && metadata.remainingDays <= 0)));
  return NextResponse.json(
    {
      success: !failedRenew,
      checkedAt: now.toISOString(),
      token: metadata,
      renewResult,
      degradedModules,
      staleModules,
      alertsTriggered,
    },
    { status: failedRenew ? 503 : 200, headers: NO_CACHE_HEADERS },
  );
}
