import { NextResponse } from "next/server";
import { runOlseraCronSync } from "@/lib/cron-olsera-sync";
import { verifyCronSecret } from "@/lib/olsera-cron-auth";
import { withOlseraSyncLock } from "@/lib/olsera-cron-lock";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// Sync Olsera menarik detail tiap order (retry 429 termasuk) — pakai durasi
// yang sama dengan endpoint manual (app/api/olsera/sync/route.ts).
export const maxDuration = 300;
const LEGACY_LOCK_LEASE_MS = 5 * 60 * 1000;

/**
 * Endpoint cron untuk auto-sync penjualan Olsera ke database.
 *
 * Dilindungi distributed lock Open API ("sales") supaya panggilan dari jadwal
 * lama tidak bertabrakan dengan /api/cron/olsera/sales atau /api/cron/olsera/inventory.
 */
export async function GET(request: Request) {
  const authHeader = request.headers.get("authorization");
  const auth = verifyCronSecret(authHeader);
  if (!auth.ok) {
    return NextResponse.json({ success: false, mode: "cron", message: auth.message }, { status: auth.status });
  }
  const locked = await withOlseraSyncLock("sales", "cron", LEGACY_LOCK_LEASE_MS, () => runOlseraCronSync(authHeader));
  if (locked.locked) {
    return NextResponse.json(
      { success: false, mode: "cron", status: "sync-in-progress", activeModule: locked.activeModule, runId: locked.runId },
      { status: 409 },
    );
  }
  return NextResponse.json(locked.result.body, { status: locked.result.status });
}
