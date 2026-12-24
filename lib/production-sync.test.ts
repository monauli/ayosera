import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_LIST_BOOKINGS_LIMIT } from "./ayo.ts";
import { computeBookingChangeMeta, filterUnlockedBookingItems, type BookingImportResult } from "./booking-sync.ts";
import {
  resolveManualPaymentEventsWindow,
  syncProductionListBookings,
  type ProductionSyncDependencies,
} from "./production-sync.ts";

type MockBooking = {
  booking_id: string;
  date: string;
  status: string;
  total_price?: number;
  field_name?: string;
  start_time?: string;
  end_time?: string;
};

function createHarness(options: {
  dbBookings: MockBooking[];
  liveByDate: Record<string, Record<string, unknown>[]>;
  liveById?: Record<string, Record<string, unknown>[]>;
  liveCancelledById?: Record<string, Record<string, unknown>[]>;
  lockedPeriods?: string[];
  throwOnLookupIds?: string[];
}) {
  const upsertedBatches: Record<string, unknown>[][] = [];
  const syncLogs: Record<string, unknown>[] = [];
  const lookupCalls: Array<{ booking_id?: string; status?: string; date?: string; limit?: number }> = [];
  const locked = new Set(options.lockedPeriods ?? []);
  const throwIds = new Set(options.throwOnLookupIds ?? []);

  const deps: ProductionSyncDependencies = {
    fetchAyoBookings: async (filters = {}) => {
      lookupCalls.push({ ...filters });
      if (filters.booking_id) {
        if (throwIds.has(filters.booking_id)) {
          throw new Error(`Lookup timeout for ${filters.booking_id}`);
        }
        const rows = filters.status === "CANCELLED"
          ? (options.liveCancelledById?.[filters.booking_id] ?? [])
          : (options.liveById?.[filters.booking_id] ?? []);
        return { error: false, status_code: 200, data: rows };
      }
      const date = filters.date ?? "";
      return { error: false, status_code: 200, data: options.liveByDate[date] ?? [] };
    },
    findMissingActiveLocalBookings: async (date, liveIds) => {
      const liveSet = new Set(liveIds);
      return options.dbBookings.filter(
        (doc) => doc.date === date && doc.status !== "CANCELLED" && !liveSet.has(doc.booking_id),
      );
    },
    findExistingBookingPeriods: async (bookingIds) => {
      const idSet = new Set(bookingIds);
      const map = new Map<string, string>();
      for (const doc of options.dbBookings) {
        if (idSet.has(doc.booking_id) && doc.date) {
          map.set(doc.booking_id, doc.date.slice(0, 7));
        }
      }
      return map;
    },
    upsertBookingItems: async (items): Promise<BookingImportResult> => {
      upsertedBatches.push(items);
      return { inserted: 0, updated: items.length, duplicate: 0, error: 0 };
    },
    writeMongoSyncLog: async (log) => {
      syncLogs.push(log as unknown as Record<string, unknown>);
    },
    isPeriodLocked: async (period) => locked.has(period),
  };

  return { deps, upsertedBatches, syncLogs, lookupCalls };
}

test("DEFAULT_LIST_BOOKINGS_LIMIT is at least 500 so busy days (>100 bookings) are not truncated", () => {
  assert.ok(DEFAULT_LIST_BOOKINGS_LIMIT >= 500, `expected >= 500, got ${DEFAULT_LIST_BOOKINGS_LIMIT}`);
});

test("reconciles bookings that disappeared from a synced date because they were rescheduled to a future date", async () => {
  const harness = createHarness({
    dbBookings: [
      { booking_id: "BK/2428/261223/0010917", date: "2026-12-23", status: "SUCCESS", total_price: 99000 },
      { booking_id: "BK/2428/261223/0010918", date: "2026-12-23", status: "SUCCESS", total_price: 99000 },
      { booking_id: "BK/2428/261223/0010900", date: "2026-12-23", status: "SUCCESS", total_price: 99000 },
      { booking_id: "MN/2428/261222/0005632", date: "2026-12-23", status: "CANCELLED", total_price: 0 },
    ],
    liveByDate: {
      "2026-12-23": [
        { booking_id: "BK/2428/261223/0010900", date: "2026-12-23", status: "SUCCESS", total_price: 99000 },
      ],
    },
    liveById: {
      "BK/2428/261223/0010917": [
        { booking_id: "BK/2428/261223/0010917", date: "2026-12-30", start_time: "19:00:00", end_time: "20:00:00", field_name: "Court No 2", status: "SUCCESS", total_price: 99000 },
      ],
      "BK/2428/261223/0010918": [
        { booking_id: "BK/2428/261223/0010918", date: "2026-12-30", start_time: "20:00:00", end_time: "21:00:00", field_name: "Court No 2", status: "SUCCESS", total_price: 99000 },
      ],
    },
  });

  const result = await syncProductionListBookings(
    { date: "2026-12-23", logProgress: false },
    harness.deps,
  );

  assert.equal(result.reconciled, 2);
  assert.equal(result.unconfirmed_missing, 0);
  assert.equal(result.days[0]?.reconciled, 2);
  // Already-CANCELLED MN booking must NOT trigger a lookup call.
  const lookedUpIds = harness.lookupCalls.filter((c) => c.booking_id).map((c) => c.booking_id);
  assert.deepEqual(lookedUpIds, ["BK/2428/261223/0010917", "BK/2428/261223/0010918"]);
  // Second upsert batch contains the two moved bookings with their new date 2026-12-30.
  assert.equal(harness.upsertedBatches.length, 2);
  assert.deepEqual(
    harness.upsertedBatches[1].map((item) => ({ id: item.booking_id, date: item.date })),
    [
      { id: "BK/2428/261223/0010917", date: "2026-12-30" },
      { id: "BK/2428/261223/0010918", date: "2026-12-30" },
    ],
  );
});

test("skips missing-booking reconciliation when daily response hits limit (possible truncation)", async () => {
  const harness = createHarness({
    dbBookings: [
      { booking_id: "BK-1", date: "2026-12-25", status: "SUCCESS" },
      { booking_id: "BK-2", date: "2026-12-25", status: "SUCCESS" },
      { booking_id: "BK-3", date: "2026-12-25", status: "SUCCESS" },
    ],
    liveByDate: {
      "2026-12-25": [
        { booking_id: "BK-1", date: "2026-12-25", status: "SUCCESS" },
        { booking_id: "BK-2", date: "2026-12-25", status: "SUCCESS" },
      ],
    },
    liveById: {
      "BK-3": [{ booking_id: "BK-3", date: "2026-12-30", status: "SUCCESS" }],
    },
  });

  const result = await syncProductionListBookings(
    { date: "2026-12-25", limit: 2, logProgress: false },
    harness.deps,
  );

  assert.equal(result.warning_days, 1);
  assert.equal(result.reconciled, 0);
  assert.equal(harness.lookupCalls.filter((c) => c.booking_id).length, 0);
});

test("skips missing-booking reconciliation when narrowing filters are active", async () => {
  const harness = createHarness({
    dbBookings: [
      { booking_id: "BK-1", date: "2026-12-23", status: "SUCCESS" },
      { booking_id: "BK-2", date: "2026-12-23", status: "SUCCESS" },
    ],
    liveByDate: {
      "2026-12-23": [{ booking_id: "BK-1", date: "2026-12-23", status: "SUCCESS" }],
    },
    liveById: {
      "BK-2": [{ booking_id: "BK-2", date: "2026-12-30", status: "SUCCESS" }],
    },
  });

  const result = await syncProductionListBookings(
    { date: "2026-12-23", field_name: "Court No 1", logProgress: false },
    harness.deps,
  );

  assert.equal(result.reconciled, 0);
  assert.equal(harness.lookupCalls.filter((c) => c.booking_id).length, 0);
});

test("respects locked omzet periods on both source and destination dates during reconciliation", async () => {
  const harness = createHarness({
    dbBookings: [
      { booking_id: "BK-LOCKED-DST", date: "2026-12-01", status: "SUCCESS" },
      { booking_id: "BK-OPEN-DST", date: "2026-12-01", status: "SUCCESS" },
    ],
    liveByDate: { "2026-12-01": [] },
    liveById: {
      "BK-LOCKED-DST": [{ booking_id: "BK-LOCKED-DST", date: "2026-11-30", status: "SUCCESS" }],
      "BK-OPEN-DST": [{ booking_id: "BK-OPEN-DST", date: "2026-12-10", status: "SUCCESS" }],
    },
    lockedPeriods: ["2026-11"],
  });

  const result = await syncProductionListBookings(
    { date: "2026-12-01", logProgress: false },
    harness.deps,
  );

  assert.equal(result.reconciled, 1);
  assert.deepEqual(
    harness.upsertedBatches[1].map((item) => item.booking_id),
    ["BK-OPEN-DST"],
  );
});

test("falls back to status=CANCELLED lookup and never fabricates/deletes when AYO returns empty", async () => {
  const harness = createHarness({
    dbBookings: [
      { booking_id: "BK-CANCELLED", date: "2026-12-23", status: "SUCCESS" },
      { booking_id: "BK-GHOST", date: "2026-12-23", status: "SUCCESS" },
    ],
    liveByDate: { "2026-12-23": [] },
    liveById: {
      "BK-CANCELLED": [],
      "BK-GHOST": [],
    },
    liveCancelledById: {
      "BK-CANCELLED": [{ booking_id: "BK-CANCELLED", date: "2026-12-23", status: "CANCELLED", total_price: 99000 }],
      "BK-GHOST": [],
    },
  });

  const result = await syncProductionListBookings(
    { date: "2026-12-23", logProgress: false },
    harness.deps,
  );

  assert.equal(result.reconciled, 1);
  assert.equal(result.unconfirmed_missing, 1);
  assert.deepEqual(
    harness.upsertedBatches[1].map((item) => ({ id: item.booking_id, status: item.status })),
    [{ id: "BK-CANCELLED", status: "CANCELLED" }],
  );
});

test("transient error on one missing booking lookup does not abort reconciling the other missing bookings", async () => {
  const harness = createHarness({
    dbBookings: [
      { booking_id: "BK-FAIL", date: "2026-12-23", status: "SUCCESS" },
      { booking_id: "BK-OK", date: "2026-12-23", status: "SUCCESS" },
    ],
    liveByDate: { "2026-12-23": [] },
    liveById: {
      "BK-OK": [{ booking_id: "BK-OK", date: "2026-12-30", status: "SUCCESS" }],
    },
    throwOnLookupIds: ["BK-FAIL"],
  });

  const result = await syncProductionListBookings(
    { date: "2026-12-23", logProgress: false },
    harness.deps,
  );

  assert.equal(result.reconciled, 1);
  assert.equal(result.error, 1);
  assert.deepEqual(
    harness.upsertedBatches[1].map((item) => item.booking_id),
    ["BK-OK"],
  );
});

test("caps missing-booking lookups at maxReconcileLookups and ignores mismatched booking_id returned by API", async () => {
  const harness = createHarness({
    dbBookings: [
      { booking_id: "BK-1", date: "2026-12-23", status: "SUCCESS" },
      { booking_id: "BK-2", date: "2026-12-23", status: "SUCCESS" },
      { booking_id: "BK-3", date: "2026-12-23", status: "SUCCESS" },
    ],
    liveByDate: { "2026-12-23": [] },
    liveById: {
      "BK-1": [{ booking_id: "BK-OTHER", date: "2026-12-30", status: "SUCCESS" }],
      "BK-2": [{ booking_id: "BK-2", date: "2026-12-30", status: "SUCCESS" }],
      "BK-3": [{ booking_id: "BK-3", date: "2026-12-30", status: "SUCCESS" }],
    },
  });

  const result = await syncProductionListBookings(
    { date: "2026-12-23", maxReconcileLookups: 2, logProgress: false },
    harness.deps,
  );

  const distinctLookedUp = new Set(harness.lookupCalls.filter((c) => c.booking_id).map((c) => c.booking_id));
  assert.deepEqual([...distinctLookedUp], ["BK-1", "BK-2"]);
  assert.equal(result.reconciled, 1);
  assert.equal(result.unconfirmed_missing, 1);
  assert.deepEqual(harness.upsertedBatches[1].map((item) => item.booking_id), ["BK-2"]);
});

test("skips reconciliation when source period is locked or reconcileMissing is false", async () => {
  const lockedHarness = createHarness({
    dbBookings: [{ booking_id: "BK-1", date: "2026-11-23", status: "SUCCESS" }],
    liveByDate: { "2026-11-23": [] },
    liveById: { "BK-1": [{ booking_id: "BK-1", date: "2026-12-30", status: "SUCCESS" }] },
    lockedPeriods: ["2026-11"],
  });
  const lockedRes = await syncProductionListBookings({ date: "2026-11-23", logProgress: false }, lockedHarness.deps);
  assert.equal(lockedRes.reconciled, 0);
  assert.equal(lockedHarness.lookupCalls.filter((c) => c.booking_id).length, 0);

  const disabledHarness = createHarness({
    dbBookings: [{ booking_id: "BK-1", date: "2026-12-23", status: "SUCCESS" }],
    liveByDate: { "2026-12-23": [] },
    liveById: { "BK-1": [{ booking_id: "BK-1", date: "2026-12-30", status: "SUCCESS" }] },
  });
  const disabledRes = await syncProductionListBookings(
    { date: "2026-12-23", reconcileMissing: false, logProgress: false },
    disabledHarness.deps,
  );
  assert.equal(disabledRes.reconciled, 0);
  assert.equal(disabledHarness.lookupCalls.filter((c) => c.booking_id).length, 0);
});

test("blocks primary upsert from moving an existing booking out of a locked omzet period into an open date", async () => {
  const harness = createHarness({
    dbBookings: [
      { booking_id: "BK-FROM-LOCKED", date: "2026-11-28", status: "SUCCESS" },
    ],
    liveByDate: {
      "2026-12-05": [
        { booking_id: "BK-FROM-LOCKED", date: "2026-12-05", status: "SUCCESS", total_price: 99000 },
        { booking_id: "BK-DEC-NEW", date: "2026-12-05", status: "SUCCESS", total_price: 99000 },
      ],
    },
    lockedPeriods: ["2026-11"],
  });

  await syncProductionListBookings(
    { date: "2026-12-05", logProgress: false },
    {
      ...harness.deps,
      findExistingBookingPeriods: async (ids) =>
        new Map(
          harness.deps
            ? ids.flatMap((id) => (id === "BK-FROM-LOCKED" ? [[id, "2026-11"] as const] : []))
            : [],
        ),
    } as ProductionSyncDependencies,
  );

  assert.equal(harness.upsertedBatches.length, 1);
  assert.deepEqual(
    harness.upsertedBatches[0].map((item) => item.booking_id),
    ["BK-DEC-NEW"],
  );
});

test("skips primary upsert completely when the synced date itself belongs to a locked omzet period", async () => {
  const harness = createHarness({
    dbBookings: [],
    liveByDate: {
      "2026-11-28": [{ booking_id: "BK-NOV-1", date: "2026-11-28", status: "SUCCESS" }],
    },
    lockedPeriods: ["2026-11"],
  });

  await syncProductionListBookings({ date: "2026-11-28", logProgress: false }, harness.deps);
  assert.equal(harness.upsertedBatches.length, 0);
});

test("fails closed (does not upsert or reconcile) when isPeriodLocked throws an error", async () => {
  const harness = createHarness({
    dbBookings: [{ booking_id: "BK-1", date: "2026-12-23", status: "SUCCESS" }],
    liveByDate: {
      "2026-12-23": [{ booking_id: "BK-2", date: "2026-12-23", status: "SUCCESS" }],
    },
  });

  const res = await syncProductionListBookings(
    { date: "2026-12-23", logProgress: false },
    {
      ...harness.deps,
      isPeriodLocked: async () => {
        throw new Error("MongoDB lock lookup timeout");
      },
    },
  );

  assert.equal(res.error, 1);
  assert.equal(harness.upsertedBatches.length, 0);
});

test("counts reconciled from actual upsert success and surfaces unconfirmed_missing in sync message", async () => {
  const harness = createHarness({
    dbBookings: [
      { booking_id: "BK-BAD", date: "2026-12-23", status: "SUCCESS" },
      { booking_id: "BK-GHOST", date: "2026-12-23", status: "SUCCESS" },
    ],
    liveByDate: { "2026-12-23": [] },
    liveById: {
      "BK-BAD": [{ booking_id: "BK-BAD", date: "2026-12-30", status: "SUCCESS" }],
      "BK-GHOST": [],
    },
    liveCancelledById: {
      "BK-GHOST": [],
    },
  });

  const res = await syncProductionListBookings(
    { date: "2026-12-23", logProgress: false },
    {
      ...harness.deps,
      upsertBookingItems: async (items) => {
        harness.upsertedBatches.push(items);
        if (items.some((i) => i.booking_id === "BK-BAD")) {
          return { inserted: 0, updated: 0, duplicate: 0, error: 1 };
        }
        return { inserted: 0, updated: items.length, duplicate: 0, error: 0 };
      },
    },
  );

  assert.equal(res.reconciled, 0);
  assert.equal(res.unconfirmed_missing, 1);
  assert.match(res.message, /unconfirmed missing 1/);
});

test("resolveManualPaymentEventsWindow handles single date, spanning future range, pure future range, and empty filter", () => {
  assert.deepEqual(
    resolveManualPaymentEventsWindow({ date: "2026-12-05" }, "2026-12-24"),
    { start: "2026-12-05", end: "2026-12-05" },
  );
  assert.deepEqual(
    resolveManualPaymentEventsWindow({ start_date: "2026-12-01", end_date: "2026-12-31" }, "2026-12-24"),
    { start: "2026-12-01", end: "2026-12-24" },
  );
  assert.equal(
    resolveManualPaymentEventsWindow({ start_date: "2026-12-25", end_date: "2026-12-31" }, "2026-12-24"),
    null,
  );
  assert.equal(
    resolveManualPaymentEventsWindow({ date: "2026-12-30" }, "2026-12-24"),
    null,
  );
  assert.equal(
    resolveManualPaymentEventsWindow({}, "2026-12-24"),
    undefined,
  );
});

test("computeBookingChangeMeta records both previousSchedule and fieldChanges when rescheduled with court change", () => {
  const rescheduledWithCourt = computeBookingChangeMeta(
    { date: "2026-12-23", start_time: "12:00:00", end_time: "13:00:00", field_name: "Court No 3", total_price: 99000, status: "SUCCESS" },
    { date: "2026-12-30", start_time: "19:00:00", end_time: "20:00:00", field_name: "Court No 2", total_price: 99000, status: "SUCCESS" },
  );
  assert.equal(rescheduledWithCourt.changeType, "rescheduled");
  assert.deepEqual(rescheduledWithCourt.previousSchedule, {
    date: "2026-12-23",
    start_time: "12:00:00",
    end_time: "13:00:00",
  });
  assert.deepEqual(rescheduledWithCourt.fieldChanges, [
    { field: "Lapangan", from: "Court No 3", to: "Court No 2" },
  ]);

  const courtOnly = computeBookingChangeMeta(
    { date: "2026-12-23", start_time: "12:00:00", end_time: "13:00:00", field_name: "Court No 3", total_price: 99000, status: "SUCCESS" },
    { date: "2026-12-23", start_time: "12:00:00", end_time: "13:00:00", field_name: "Court No 4", total_price: 99000, status: "SUCCESS" },
  );
  assert.equal(courtOnly.changeType, "updated");
  assert.equal(courtOnly.previousSchedule, undefined);
  assert.deepEqual(courtOnly.fieldChanges, [
    { field: "Lapangan", from: "Court No 3", to: "Court No 4" },
  ]);
});

test("filterUnlockedBookingItems blocks writes into or moves out of locked omzet periods and fails closed on DB error", async () => {
  const locked = new Set(["2026-10", "2026-11"]);
  const existing = new Map<string, string>([
    ["BK-MOVE-OUT", "2026-10"],
    ["BK-MOVE-IN", "2026-12"],
    ["BK-OPEN", "2026-12"],
  ]);

  const res = await filterUnlockedBookingItems(
    [
      { booking_id: "BK-MOVE-OUT", date: "2026-12-30", status: "SUCCESS" },
      { booking_id: "BK-MOVE-IN", date: "2026-11-15", status: "SUCCESS" },
      { booking_id: "BK-NEW-LOCKED", date: "2026-10-05", status: "SUCCESS" },
      { booking_id: "BK-OPEN", date: "2026-12-30", status: "SUCCESS" },
    ],
    {
      findExistingBookingPeriods: async () => existing,
      isPeriodLocked: async (period) => locked.has(period),
    },
  );

  assert.deepEqual(
    res.writable.map((item) => item.booking_id),
    ["BK-OPEN"],
  );
  assert.equal(res.skippedLocked, 3);
  assert.deepEqual(res.lockedPeriods, ["2026-10", "2026-11"]);

  // Empty batch returns cleanly without calling dependencies.
  const emptyRes = await filterUnlockedBookingItems([], {
    findExistingBookingPeriods: async () => {
      throw new Error("should not be called");
    },
    isPeriodLocked: async () => {
      throw new Error("should not be called");
    },
  });
  assert.deepEqual(emptyRes, { writable: [], skippedLocked: 0, lockedPeriods: [] });

  // Fail closed: transient lock lookup error must propagate rather than allowing write.
  await assert.rejects(
    () =>
      filterUnlockedBookingItems(
        [{ booking_id: "BK-FAIL", date: "2026-12-30", status: "SUCCESS" }],
        {
          findExistingBookingPeriods: async () => new Map(),
          isPeriodLocked: async () => {
            throw new Error("Mongo transient error");
          },
        },
      ),
    /Mongo transient error/,
  );

  // Whitespace around booking_id or date must not bypass locked-period checks.
  const paddedRes = await filterUnlockedBookingItems(
    [
      { booking_id: " BK-MOVE-OUT ", date: "2026-12-30", status: "SUCCESS" },
      { booking_id: "BK-PADDED-DATE", date: " 2026-11-15 ", status: "SUCCESS" },
      { booking_id: " BK-OPEN ", date: " 2026-12-30 ", status: "SUCCESS" },
    ],
    {
      findExistingBookingPeriods: async (ids) => {
        assert.ok(ids.includes("BK-MOVE-OUT"), "booking_id must be trimmed before DB lookup");
        return existing;
      },
      isPeriodLocked: async (period) => locked.has(period),
    },
  );
  assert.deepEqual(
    paddedRes.writable.map((item) => String(item.booking_id).trim()),
    ["BK-OPEN"],
  );
  assert.equal(paddedRes.skippedLocked, 2);
  assert.deepEqual(paddedRes.lockedPeriods, ["2026-10", "2026-11"]);
});

test("reconcileMissing runs lookups with bounded concurrency (<=3) and preserves deterministic upsert order", async () => {
  const candidates = ["BK-1", "BK-2", "BK-3", "BK-4", "BK-5", "BK-6"];
  let inFlight = 0;
  let maxInFlight = 0;

  const harness = createHarness({
    dbBookings: candidates.map((id) => ({ booking_id: id, date: "2026-12-23", status: "SUCCESS" })),
    liveByDate: { "2026-12-23": [] },
    liveById: Object.fromEntries(
      candidates.map((id) => [id, [{ booking_id: id, date: "2026-12-30", status: "SUCCESS" }]]),
    ),
  });

  const baseFetch = harness.deps.fetchAyoBookings!;
  const result = await syncProductionListBookings(
    { date: "2026-12-23", logProgress: false },
    {
      ...harness.deps,
      fetchAyoBookings: async (filters) => {
        if (filters?.booking_id) {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          // Vary latency in reverse order so out-of-order completion still yields deterministic output order.
          const idx = Number(filters.booking_id.split("-")[1] ?? 1);
          await new Promise((resolve) => setTimeout(resolve, (7 - idx) * 8));
          inFlight -= 1;
        }
        return baseFetch(filters);
      },
    },
  );

  assert.equal(result.reconciled, 6);
  assert.ok(maxInFlight >= 2 && maxInFlight <= 3, `expected bounded concurrency in [2..3], got ${maxInFlight}`);
  assert.deepEqual(
    harness.upsertedBatches[1].map((item) => item.booking_id),
    candidates,
  );
});
