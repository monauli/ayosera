import "server-only";
import { randomUUID } from "node:crypto";
import { planBackfill } from "./ayo-payment-events-backfill.ts";
import { aggregatePaymentEvents, planPaymentEventUpsert } from "./ayo-payment-events-engine.ts";
import { fetchAyoPaymentEvents, validatePaymentPeriod } from "./ayo-payment-events.ts";
import type { AyoPaymentEventStagingEvent, AyoPaymentEventStagingRun } from "./ayo-payment-event-staging.ts";
import type { AyoPaymentEventSyncStateDocument } from "./mongodb.ts";

export const PAYMENT_EVENT_SYNC_STATE_ID = "ayo-payment-events-auto-sync" as const;
export const PAYMENT_EVENT_SYNC_RUN_ID = "ayo-sync:rolling";
export const PAYMENT_EVENT_SYNC_OVERLAP_DAYS = 7;
const LOCK_MS = 55_000;

export function isPaymentEventsSyncEnabled(env: Record<string, string | undefined> = process.env) { return env.AYO_PAYMENT_EVENTS_SYNC_ENABLED === "true"; }

function jakartaDate(now: Date) {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Jakarta", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(now);
  const value = (type: string) => parts.find((part) => part.type === type)?.value;
  return `${value("year")}-${value("month")}-${value("day")}`;
}
function shiftDays(date: string, days: number) { const value = new Date(`${date}T00:00:00.000Z`); value.setUTCDate(value.getUTCDate() + days); return value.toISOString().slice(0, 10); }
function safeError(error: unknown) { return (error instanceof Error ? error.message : "AYO payment-event sync gagal.").replace(/mongodb(?:\+srv)?:\/\/[^\s]+/gi, "mongodb://[redacted]").replace(/AYO_MOBILE_TOKEN\s*[=:]\s*[^\s&]+/gi, "AYO_MOBILE_TOKEN=[redacted]"); }

export function resolvePaymentEventSyncWindow(lastSuccessfulSyncAt: Date | null, now: Date, initialStart?: string) {
  const end = jakartaDate(now);
  const configured = initialStart && /^\d{4}-\d{2}-\d{2}$/.test(initialStart) ? initialStart : `${end.slice(0, 7)}-01`;
  const start = lastSuccessfulSyncAt ? shiftDays(lastSuccessfulSyncAt.toISOString().slice(0, 10), -PAYMENT_EVENT_SYNC_OVERLAP_DAYS) : configured;
  return { start: start > end ? end : start, end };
}

type State = Partial<AyoPaymentEventSyncStateDocument> & { _id: typeof PAYMENT_EVENT_SYNC_STATE_ID; lockUntil?: Date };
type StateCollection = { findOne(filter: Record<string, unknown>): Promise<State | null>; findOneAndUpdate(filter: Record<string, unknown>, update: Record<string, unknown>, options: { upsert: true; returnDocument: "after" }): Promise<State | null>; updateOne(filter: Record<string, unknown>, update: Record<string, unknown>, options?: { upsert?: boolean }): Promise<unknown> };
type EventsCollection = { find(filter: Record<string, unknown>): { toArray(): Promise<AyoPaymentEventStagingEvent[]> }; bulkWrite(operations: unknown[]): Promise<unknown> };
type RunsCollection = { updateOne(filter: Record<string, unknown>, update: Record<string, unknown>, options: { upsert: true }): Promise<unknown> };
export type PaymentEventAutoSyncContext = { state: StateCollection; events: EventsCollection; runs: RunsCollection; fetch?: typeof fetchAyoPaymentEvents; now?: () => Date; env?: Record<string, string | undefined>; forceWindow?: { start: string; end: string }; isPeriodLocked?: (period: string) => Promise<boolean> };

export async function syncAyoPaymentEventsAutomatically(context: PaymentEventAutoSyncContext) {
  const now = (context.now ?? (() => new Date()))();
  const runId = randomUUID();
  const lockUntil = new Date(now.getTime() + LOCK_MS);
  let locked: State | null = null;
  try {
    locked = await context.state.findOneAndUpdate({ _id: PAYMENT_EVENT_SYNC_STATE_ID, $or: [{ lockUntil: { $lte: now } }, { lockUntil: { $exists: false } }] }, { $set: { lockUntil, lastAttemptAt: now, source: "ayo-report-transactions", runId } }, { upsert: true, returnDocument: "after" });
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && (error as { code?: number }).code === 11000) {
      return { skipped: true as const, reason: "locked" as const };
    }
    throw error;
  }
  if (!locked || locked.runId !== runId) return { skipped: true as const, reason: "locked" as const };
  try {
    const window = context.forceWindow ?? resolvePaymentEventSyncWindow(locked.lastSuccessfulSyncAt ?? null, now, context.env?.AYO_PAYMENT_EVENTS_SYNC_START_DATE);
    const api = await (context.fetch ?? fetchAyoPaymentEvents)(window.start, window.end);
    const normalized = planPaymentEventUpsert(api.events);
    const validation = validatePaymentPeriod({ startDate: window.start, endDate: window.end, events: normalized.events, expectedTotalTransaction: api.expectedTotalTransaction, expectedTotal: api.expectedTotal, conflictCount: normalized.conflicts + normalized.invalid });
    if (validation.status !== "validated") throw new Error(`Payment-event batch invalid: ${validation.reason ?? "unknown"}`);
    const existing = await context.events.find({ runId: PAYMENT_EVENT_SYNC_RUN_ID, eventDate: { $gte: new Date(`${window.start}T00:00:00.000Z`), $lte: new Date(`${window.end}T23:59:59.999Z`) } }).toArray();
    const plan = planBackfill(normalized.events, existing.map((event) => event.payload));
    if (plan.conflict) throw new Error("Payment-event identity conflict.");
    const fetchedAt = (context.now ?? (() => new Date()))();
    // Jangan pernah menulis payment event ke periode omzet yang sudah dikunci
    // (mis. jendela overlap 7 hari di awal bulan baru yang menyentuh bulan lalu).
    let writableEvents = plan.finalProjectedEvents;
    if (context.isPeriodLocked && writableEvents.length > 0) {
      const periods = [...new Set(writableEvents.map((event) => event.eventDate.toISOString().slice(0, 7)))];
      const lockedPeriods = new Set<string>();
      for (const period of periods) {
        if (await context.isPeriodLocked(period).catch(() => false)) lockedPeriods.add(period);
      }
      if (lockedPeriods.size > 0) {
        writableEvents = writableEvents.filter((event) => !lockedPeriods.has(event.eventDate.toISOString().slice(0, 7)));
      }
    }
    if (writableEvents.length > 0) {
      await context.events.bulkWrite(writableEvents.map((event) => ({ updateOne: { filter: { _id: `${PAYMENT_EVENT_SYNC_RUN_ID}:${event._id}` }, update: { $set: { ...event, _id: `${PAYMENT_EVENT_SYNC_RUN_ID}:${event._id}`, runId: PAYMENT_EVENT_SYNC_RUN_ID, period: event.eventDate.toISOString().slice(0, 7), eventIdentity: event.identity, payload: event, fetchedAt } }, upsert: true } })));
    }
    const aggregate = aggregatePaymentEvents(normalized.events);
    const run: Omit<AyoPaymentEventStagingRun, "updatedAt"> = { _id: PAYMENT_EVENT_SYNC_RUN_ID, periods: {}, status: "staging", createdAt: now, createdBy: "auto-sync" };
    await context.runs.updateOne({ _id: PAYMENT_EVENT_SYNC_RUN_ID }, { $setOnInsert: run, $set: { updatedAt: fetchedAt } }, { upsert: true });
    // Backfill window historis (forceWindow) tidak boleh memundurkan checkpoint harian lastSuccessfulSyncAt.
    const shouldAdvanceCheckpoint = !context.forceWindow || !locked.lastSuccessfulSyncAt;
    await context.state.updateOne(
      { _id: PAYMENT_EVENT_SYNC_STATE_ID, runId },
      {
        $set: {
          ...(shouldAdvanceCheckpoint ? { lastSuccessfulSyncAt: fetchedAt, periodStart: window.start, periodEnd: window.end } : {}),
          rowsFetched: api.events.length,
          inserted: plan.wouldInsert,
          updated: plan.wouldUpdate,
          unchanged: plan.unchanged,
          duplicate: normalized.duplicates,
          conflict: normalized.conflicts + plan.conflict,
          invalid: normalized.invalid,
          totalAmount: aggregate.totalAmount,
          lastError: null,
          lockUntil: new Date(0),
          source: "ayo-report-transactions",
          runId,
        },
      },
    );
    return { skipped: false as const, window, rowsFetched: api.events.length, inserted: plan.wouldInsert, updated: plan.wouldUpdate, unchanged: plan.unchanged, duplicate: normalized.duplicates, conflict: normalized.conflicts + plan.conflict, invalid: normalized.invalid, totalAmount: aggregate.totalAmount };
  } catch (error) {
    await context.state.updateOne({ _id: PAYMENT_EVENT_SYNC_STATE_ID, runId }, { $set: { lastError: safeError(error), lockUntil: new Date(0) } });
    throw error;
  }
}

export async function maybeSyncAyoPaymentEvents(context?: Partial<PaymentEventAutoSyncContext>) {
  if (!isPaymentEventsSyncEnabled(context?.env)) return { skipped: true as const, reason: "disabled" as const };
  const [{ collections }, { currentStoreId }, { getOmzetPeriodLock }] = await Promise.all([
    import("./mongodb.ts"),
    import("./olsera-store-id.ts"),
    import("./reconciliation-omzet-period-lock.ts"),
  ]);
  const c = await collections();
  const isPeriodLocked = context?.isPeriodLocked ?? (async (period: string) => {
    const lock = await getOmzetPeriodLock(currentStoreId(), period);
    return lock?.status === "locked";
  });
  return syncAyoPaymentEventsAutomatically({ state: c.ayoPaymentEventSyncState as unknown as StateCollection, events: c.ayoPaymentEventStagingEvents as unknown as EventsCollection, runs: c.ayoPaymentEventStagingRuns as unknown as RunsCollection, isPeriodLocked, ...context });
}
