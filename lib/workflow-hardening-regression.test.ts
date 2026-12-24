import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { syncAyoPaymentEventsAutomatically, PAYMENT_EVENT_SYNC_RUN_ID } from "./ayo-payment-events-auto-sync.ts";
import { normalizeAyoPaymentEvent } from "./ayo-payment-events.ts";

test("security: /api/auth/[...all] memblokir sign-up dan sign-in publik dengan 403", async () => {
  const source = await readFile(new URL("../app/api/auth/[...all]/route.ts", import.meta.url), "utf8");
  assert.match(source, /\/api\/auth\/sign-up/);
  assert.match(source, /\/api\/auth\/sign-in/);
  assert.match(source, /status:\s*403/);
});

test("security: /api/users GET dan POST wajib requireSupervisor()", async () => {
  const source = await readFile(new URL("../app/api/users/route.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /\brequireUser\(/);
  const matches = source.match(/await requireSupervisor\(\)/g) ?? [];
  assert.equal(matches.length, 2, "GET dan POST /api/users keduanya wajib requireSupervisor()");
});

test("security: ensureDefaultAdmin tidak lagi membuat akun dengan password hardcode ChangeMe123!", async () => {
  const source = await readFile(new URL("./auth.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /process\.env\.ADMIN_PASSWORD\s*\|\|\s*"ChangeMe123!"/);
  assert.match(source, /password === "ChangeMe123!"/);
});

test("security: endpoint mutasi AYO memiliki guard modul/peran dan tidak meracuni syncLogs saat 401/403", async () => {
  const [resSrc, cancelSrc, fieldsSrc, syncSrc] = await Promise.all([
    readFile(new URL("../app/api/reservations/route.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/api/reservations/cancel/route.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/api/fields/sync/route.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/api/sync/route.ts", import.meta.url), "utf8"),
  ]);
  assert.match(resSrc, /requireModule\("transaksi"\)/);
  assert.match(cancelSrc, /requireModule\("transaksi"\)/);
  assert.match(fieldsSrc, /requireAnyModule\("dasbor", "transaksi"\)/);
  assert.ok(syncSrc.indexOf("if (error instanceof Response) return error;") < syncSrc.indexOf("await logSyncFailure("));
  assert.ok(resSrc.indexOf("if (error instanceof Response) return error;") < resSrc.indexOf('status: "failed"'));
  assert.ok(cancelSrc.indexOf("if (error instanceof Response) return error;") < cancelSrc.indexOf('status: "failed"'));
});

test("security: webhook AYO memiliki verifikasi HMAC-SHA256 timingSafeEqual", async () => {
  const source = await readFile(new URL("../app/api/webhooks/ayo/route.ts", import.meta.url), "utf8");
  assert.match(source, /createHmac\("sha256"/);
  assert.match(source, /timingSafeEqual/);
});

test("safety: webhook AYO tidak menolak tanda tangan yang tidak cocok selama mode ketat belum dinyalakan", async () => {
  // Skema tanda tangan AYO belum dikonfirmasi resmi; tebakan HMAC-hex yang salah tidak boleh
  // menolak semua webhook asli. Penolakan hanya berlaku bila AYO_WEBHOOK_VERIFY_SIGNATURE=true.
  const source = await readFile(new URL("../app/api/webhooks/ayo/route.ts", import.meta.url), "utf8");
  const fn = source.match(/function verifyAyoWebhookSignature[\s\S]*?\r?\n}\r?\n/)?.[0] ?? "";
  assert.ok(fn, "verifyAyoWebhookSignature tidak ditemukan");
  assert.match(fn, /status: "invalid", reject: strict/);
  assert.doesNotMatch(fn, /status: "(invalid|missing|unconfigured)", reject: true/);
});

test("cron sync AYO: backlog dan payment events dikerjakan lewat after() agar balasan cron di bawah batas 30 detik cron-job.org", async () => {
  const [source, manualSyncSrc] = await Promise.all([
    readFile(new URL("../app/api/cron/sync/route.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/api/sync/route.ts", import.meta.url), "utf8"),
  ]);
  assert.match(source, /import \{[^}]*\bafter\b[^}]*\} from "next\/server"/);
  const afterBlock = source.match(/after\(async \(\) => \{[\s\S]*?\r?\n {4}\}\);/)?.[0] ?? "";
  assert.ok(afterBlock, "blok after() tidak ditemukan");
  const peIdx = afterBlock.indexOf("maybeSyncAyoPaymentEvents(");
  const backlogIdx = afterBlock.indexOf("syncAyoBacklog(");
  const upcomingIdx = afterBlock.indexOf("syncAyoUpcoming(");
  assert.ok(peIdx >= 0 && backlogIdx > peIdx && upcomingIdx > backlogIdx, "maybeSyncAyoPaymentEvents harus jalan paling awal di after() sebelum backlog dan upcoming");
  const beforeAfter = source.slice(0, source.indexOf("after(async"));
  assert.doesNotMatch(beforeAfter, /await syncAyoBacklog\(|await syncAyoUpcoming\(|await maybeSyncAyoPaymentEvents\(\)/);
  assert.match(source, /deferred:\s*\["paymentEvents",\s*"backlog",\s*"upcoming"\]/);
  assert.match(source, /maxReconcileLookups:/);
  assert.match(source, /export const maxDuration = 60;/);
  assert.match(manualSyncSrc, /resolveManualPaymentEventsWindow/);
});

test("integrity: reconciliation-runner tidak memiliki konflik $setOnInsert + $inc pada occurrenceCount (MongoDB code 40)", async () => {
  const source = await readFile(new URL("./reconciliation-runner.ts", import.meta.url), "utf8");
  const incIdx = source.indexOf("$inc: { occurrenceCount: 1 }");
  assert.ok(incIdx > 0, "$inc occurrenceCount harus ada");
  const blockStart = source.lastIndexOf("$setOnInsert:", incIdx);
  assert.ok(blockStart > 0 && blockStart < incIdx);
  const setOnInsertBlock = source.slice(blockStart, incIdx);
  assert.doesNotMatch(setOnInsertBlock, /occurrenceCount/);
});

test("period-lock: financial step, financial cron, import addon, manual sync, dan webhook AYO memeriksa kunci periode", async () => {
  const [stepSrc, finCronSrc, addonSrc, syncSrc, webhookSrc] = await Promise.all([
    readFile(new URL("../app/api/olsera/financial/sync/step/route.ts", import.meta.url), "utf8"),
    readFile(new URL("./cron-olsera-financial.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/api/transactions/addons/import/route.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/api/sync/route.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/api/webhooks/ayo/route.ts", import.meta.url), "utf8"),
  ]);
  assert.match(stepSrc, /assertOmzetPeriodNotLocked/);
  assert.match(stepSrc, /status:\s*423/);
  assert.match(finCronSrc, /period-locked/);
  assert.match(addonSrc, /assertOmzetPeriodNotLocked/);
  assert.match(addonSrc, /status:\s*423/);
  assert.match(syncSrc, /const lockStart = filters\.start_date \|\| filters\.date \|\| filters\.end_date;/);
  assert.match(syncSrc, /const lockEnd = filters\.end_date \|\| filters\.date \|\| filters\.start_date;/);
  assert.match(syncSrc, /assertOmzetRangeNotLocked\(currentStoreId\(\), lockStart, lockEnd\)/);
  const filterIdx = webhookSrc.indexOf("filterUnlockedBookingItems(items)");
  const syncIdx = webhookSrc.indexOf("syncBookingItems(writable,");
  assert.ok(filterIdx > 0 && syncIdx > filterIdx, "webhook AYO wajib memfilter periode terkunci sebelum syncBookingItems");
});

test("ayo-payment-events-auto-sync: E11000 lock ditangani aman, hari kosong tidak memanggil bulkWrite([]), dan backfill tidak memundurkan checkpoint", async () => {
  const now = new Date("2026-09-10T12:00:00Z");

  // 1) E11000 duplicate key saat race lock -> skipped: locked
  const dupResult = await syncAyoPaymentEventsAutomatically({
    state: {
      async findOne() { return null; },
      async findOneAndUpdate() {
        const err = Object.assign(new Error("E11000 duplicate key"), { code: 11000 });
        throw err;
      },
      async updateOne() {},
    },
    events: {
      find() { return { async toArray() { return []; } }; },
      async bulkWrite() { throw new Error("tidak boleh dipanggil"); },
    },
    runs: { async updateOne() {} },
    now: () => now,
  });
  assert.deepEqual(dupResult, { skipped: true, reason: "locked" });

  // 2) Hari kosong (0 transaksi) -> bulkWrite tidak dipanggil
  let bulkWriteCalls = 0;
  const stateDoc: Record<string, unknown> = {
    _id: "ayo-payment-events-auto-sync",
    lockUntil: new Date(0),
    lastSuccessfulSyncAt: new Date("2026-09-09T12:00:00Z"),
    periodStart: "2026-09-02",
    periodEnd: "2026-09-09",
  };
  const emptyResult = await syncAyoPaymentEventsAutomatically({
    state: {
      async findOne() { return stateDoc as never; },
      async findOneAndUpdate(_f, update: { $set?: Record<string, unknown> }) {
        Object.assign(stateDoc, update.$set);
        return { ...stateDoc } as never;
      },
      async updateOne(_f, update: { $set?: Record<string, unknown> }) {
        Object.assign(stateDoc, update.$set);
      },
    },
    events: {
      find() { return { async toArray() { return []; } }; },
      async bulkWrite(ops: unknown[]) {
        bulkWriteCalls++;
        if (ops.length === 0) throw new Error("bulkWrite([]) dilarang MongoDB");
      },
    },
    runs: { async updateOne() {} },
    fetch: async () => ({ events: [], expectedTotalTransaction: 0, expectedTotal: 0 }),
    now: () => now,
    forceWindow: { start: "2026-08-01", end: "2026-08-06" },
  });
  assert.equal(emptyResult.skipped, false);
  assert.equal(bulkWriteCalls, 0, "bulkWrite tidak boleh dipanggil saat 0 event");
  assert.equal((stateDoc.lastSuccessfulSyncAt as Date).toISOString(), "2026-09-09T12:00:00.000Z", "forceWindow backfill tidak boleh menimpa lastSuccessfulSyncAt");
  assert.equal(stateDoc.periodEnd, "2026-09-09", "forceWindow backfill tidak boleh memundurkan periodEnd");

  // 3) Normal run dengan 1 event tetap memajukan lastSuccessfulSyncAt
  const sampleEvent = normalizeAyoPaymentEvent({
    source_table: "order_detail",
    booking_id: "BK-1",
    reservation_payment_id: "RP-1",
    id: 1,
    payment_date: "2026-09-10T08:00:00Z",
    total: 100000,
    final_status: "PAID",
  }, now);
  const normalResult = await syncAyoPaymentEventsAutomatically({
    state: {
      async findOne() { return stateDoc as never; },
      async findOneAndUpdate(_f, update: { $set?: Record<string, unknown> }) {
        Object.assign(stateDoc, update.$set);
        return { ...stateDoc } as never;
      },
      async updateOne(_f, update: { $set?: Record<string, unknown> }) {
        Object.assign(stateDoc, update.$set);
      },
    },
    events: {
      find() { return { async toArray() { return [{ ...sampleEvent, _id: `${PAYMENT_EVENT_SYNC_RUN_ID}:${sampleEvent._id}`, runId: PAYMENT_EVENT_SYNC_RUN_ID, period: "2026-09", eventIdentity: sampleEvent.identity, payload: sampleEvent, fetchedAt: now }]; } }; },
      async bulkWrite() { bulkWriteCalls++; },
    },
    runs: { async updateOne() {} },
    fetch: async () => ({ events: [sampleEvent], expectedTotalTransaction: 1, expectedTotal: 100000 }),
    now: () => now,
  });
  assert.equal(normalResult.skipped, false);
  assert.equal(bulkWriteCalls, 1);
  assert.equal((stateDoc.lastSuccessfulSyncAt as Date).toISOString(), now.toISOString());
});

test("ayo-payment-events-auto-sync: overlap 7 hari melewati periode omzet yang sudah dikunci", async () => {
  const now = new Date("2026-10-02T08:00:00Z");
  const lockedMonthEvent = normalizeAyoPaymentEvent({
    source_table: "order_detail",
    booking_id: "BK-SEP",
    reservation_payment_id: "RP-SEP",
    id: 101,
    payment_date: "2026-09-29T08:00:00Z",
    total: 100000,
    final_status: "PAID",
  }, now);
  const openMonthEvent = normalizeAyoPaymentEvent({
    source_table: "order_detail",
    booking_id: "BK-OCT",
    reservation_payment_id: "RP-OCT",
    id: 102,
    payment_date: "2026-10-01T08:00:00Z",
    total: 150000,
    final_status: "PAID",
  }, now);

  const writtenOps: unknown[] = [];
  const stateDoc: Record<string, unknown> = {
    _id: "ayo-payment-events-auto-sync",
    lockUntil: new Date(0),
    lastSuccessfulSyncAt: new Date("2026-10-01T08:00:00Z"),
  };
  await syncAyoPaymentEventsAutomatically({
    state: {
      async findOne() { return stateDoc as never; },
      async findOneAndUpdate(_f, update: { $set?: Record<string, unknown> }) {
        Object.assign(stateDoc, update.$set);
        return { ...stateDoc } as never;
      },
      async updateOne(_f, update: { $set?: Record<string, unknown> }) {
        Object.assign(stateDoc, update.$set);
      },
    },
    events: {
      find() { return { async toArray() { return []; } }; },
      async bulkWrite(ops: unknown[]) { writtenOps.push(...ops); },
    },
    runs: { async updateOne() {} },
    fetch: async () => ({ events: [lockedMonthEvent, openMonthEvent], expectedTotalTransaction: 2, expectedTotal: 250000 }),
    now: () => now,
    isPeriodLocked: async (period) => period === "2026-09",
  });

  assert.equal(writtenOps.length, 1, "hanya event periode terbuka (2026-10) yang boleh ditulis");
  assert.match(JSON.stringify(writtenOps[0]), /BK-OCT/);
  assert.doesNotMatch(JSON.stringify(writtenOps[0]), /BK-SEP/);
});

test("security & cron contracts: normalisasi path auth, default HTTP 503/502 cron, lock legacy cron, dan monitor memakai token aktif DB", async () => {
  const [authRoute, salesRoute, invRoute, finRoute, recheckRoute, syncCron, legacyCron, monitorRoute, auditCron] = await Promise.all([
    readFile(new URL("../app/api/auth/[...all]/route.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/api/cron/olsera/sales/route.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/api/cron/olsera/inventory/route.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/api/cron/olsera/financial/route.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/api/cron/olsera/financial/revenue-recheck/route.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/api/cron/sync/route.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/api/cron/olsera-sync/route.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/api/private/integration-monitor/route.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/api/cron/integration-audit/route.ts", import.meta.url), "utf8"),
  ]);

  assert.match(authRoute, /decodeURIComponent/);
  assert.match(authRoute, /replace\(\/\\\/\+\/g,\s*"\/"\)/);
  for (const routeSrc of [salesRoute, invRoute, finRoute, recheckRoute]) {
    assert.match(routeSrc, /!softError && status === 200 && body\.success === false/);
    assert.match(routeSrc, /503/);
  }
  assert.match(syncCron, /overallSuccess \? 200 : 502/);
  assert.match(legacyCron, /withOlseraSyncLock\("sales",\s*"cron"/);
  assert.match(monitorRoute, /getActiveOlseraFinancialToken/);
  assert.match(monitorRoute, /if \(toInsert\.length > 0\)/);
  assert.match(auditCron, /maxDuration = 300/);
  assert.match(auditCron, /getActiveOlseraFinancialToken/);
});
