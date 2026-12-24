import { mkdir, writeFile } from "fs/promises";
import path from "path";
import {
  DEFAULT_LIST_BOOKINGS_LIMIT,
  fetchAyoBookings,
  type AyoBookingPayload,
} from "./ayo.ts";
import {
  upsertBookingItems,
  writeMongoSyncLog,
  type BookingImportResult,
} from "./booking-sync.ts";
import { collections, withMongo } from "./mongodb.ts";
import { currentStoreId } from "./olsera-store-id.ts";
import { isCancelledTransaction } from "./revenue.ts";

const INCOMPLETE_DAY_WARNING = "Possible incomplete day because received count reached limit.";
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const DEFAULT_MAX_RECONCILE_LOOKUPS_PER_DAY = 50;
const RECONCILE_LOOKUP_CONCURRENCY = 3;

export type ProductionSyncDayResult = {
  date: string;
  received: number;
  inserted: number;
  updated: number;
  duplicate: number;
  error: number;
  reconciled: number;
  unconfirmed_missing: number;
  warning?: string;
  error_message?: string;
};

export type ProductionSyncResult = {
  message: string;
  total_received: number;
  inserted: number;
  updated: number;
  duplicate: number;
  error: number;
  reconciled: number;
  unconfirmed_missing: number;
  total_days_synced: number;
  warning_days: number;
  recordsProcessed: number;
  days: ProductionSyncDayResult[];
};

export type ProductionListBookingsSyncOptions = Omit<AyoBookingPayload, "token" | "signature"> & {
  startedAt?: Date;
  type?: "manual" | "scheduled" | "backfill";
  /** Tulis sample JSON respons API ke disk (lib lokal/dev). Default false karena
   *  filesystem Vercel read-only. */
  saveSamples?: boolean;
  logProgress?: boolean;
  /** Re-verify local active bookings missing from a complete daily list-bookings response. Default true. */
  reconcileMissing?: boolean;
  /** Cap per-day booking_id lookups during missing-booking reconciliation. Default 50. */
  maxReconcileLookups?: number;
};

export type LocalActiveBookingCandidate = {
  booking_id: string;
  date?: string;
  status?: string;
  raw?: unknown;
};

export type ProductionSyncDependencies = {
  fetchAyoBookings?: typeof fetchAyoBookings;
  upsertBookingItems?: typeof upsertBookingItems;
  writeMongoSyncLog?: typeof writeMongoSyncLog;
  findMissingActiveLocalBookings?: (date: string, liveIds: string[]) => Promise<LocalActiveBookingCandidate[]>;
  findExistingBookingPeriods?: (bookingIds: string[]) => Promise<Map<string, string>>;
  isPeriodLocked?: (period: string) => Promise<boolean>;
};

async function defaultFindMissingActiveLocalBookings(date: string, liveIds: string[]): Promise<LocalActiveBookingCandidate[]> {
  return withMongo(async () => {
    const { bookings } = await collections();
    return bookings
      .find({
        date,
        ...(liveIds.length ? { booking_id: { $nin: liveIds } } : {}),
        status: { $ne: "CANCELLED" },
      })
      .project<LocalActiveBookingCandidate>({ booking_id: 1, date: 1, status: 1, raw: 1 })
      .toArray();
  });
}

async function defaultFindExistingBookingPeriods(bookingIds: string[]): Promise<Map<string, string>> {
  if (!bookingIds.length) return new Map();
  return withMongo(async () => {
    const { bookings } = await collections();
    const docs = await bookings
      .find({ booking_id: { $in: bookingIds } })
      .project<{ booking_id: string; date?: string }>({ booking_id: 1, date: 1 })
      .toArray();
    const periods = new Map<string, string>();
    for (const doc of docs) {
      const period = typeof doc.date === "string" ? doc.date.slice(0, 7) : "";
      if (doc.booking_id && /^\d{4}-\d{2}$/.test(period)) {
        periods.set(doc.booking_id, period);
      }
    }
    return periods;
  });
}

async function defaultIsPeriodLocked(period: string): Promise<boolean> {
  return withMongo(async () => {
    const { reconciliationOmzetPeriodLocks } = await collections();
    const lock = await reconciliationOmzetPeriodLocks.findOne({ _id: `${currentStoreId()}:${period}` });
    return lock?.status === "locked";
  });
}

/**
 * Resolves the payment-events sync window for a manual `/api/sync` request.
 * - Returns `undefined` when no date filter was provided (use default rolling window).
 * - Returns `null` when the requested range starts strictly in the future (`> today`),
 *   so future bookings do not prematurely stage payment events before their play date.
 * - Clamps `end` to `today` when a range spans across today into future dates.
 */
export function resolveManualPaymentEventsWindow(
  filters: Pick<ProductionListBookingsSyncOptions, "date" | "start_date" | "end_date">,
  today = todayJakarta(),
): { start: string; end: string } | null | undefined {
  const rawStart = filters.start_date || filters.date || filters.end_date;
  const rawEnd = filters.end_date || filters.date || filters.start_date;
  if (!rawStart || !rawEnd) return undefined;
  if (rawStart > today) return null;
  return { start: rawStart, end: rawEnd > today ? today : rawEnd };
}

function hasNarrowingFilter(options: ProductionListBookingsSyncOptions) {
  return Boolean(
    options.booking_id ||
      options.field_name ||
      options.start_time ||
      options.end_time ||
      options.booking_source ||
      options.status,
  );
}

export async function syncProductionListBookings(
  options: ProductionListBookingsSyncOptions = {},
  deps: ProductionSyncDependencies = {},
) {
  const startedAt = options.startedAt || new Date();
  const limit = normalizeLimit(options.limit);
  const dates = resolveSyncDates(options);
  const baseFilters = toDailyListBookingFilters(options, limit);
  const fetchBookings = deps.fetchAyoBookings ?? fetchAyoBookings;
  const upsertItems = deps.upsertBookingItems ?? upsertBookingItems;
  const writeLog = deps.writeMongoSyncLog ?? writeMongoSyncLog;
  const findMissingLocal = deps.findMissingActiveLocalBookings ?? defaultFindMissingActiveLocalBookings;
  const findExistingPeriods = deps.findExistingBookingPeriods ?? defaultFindExistingBookingPeriods;
  const checkPeriodLocked = deps.isPeriodLocked ?? defaultIsPeriodLocked;
  const lockedCache = new Map<string, boolean>();
  const isPeriodLockedCached = async (period: string) => {
    if (!/^\d{4}-\d{2}$/.test(period)) return false;
    const cached = lockedCache.get(period);
    if (cached !== undefined) return cached;
    // Fail closed: do NOT swallow lock-check errors as `false`, or a transient
    // DB failure could silently mutate/move bookings in a locked omzet period.
    const locked = await checkPeriodLocked(period);
    lockedCache.set(period, locked);
    return locked;
  };
  const canReconcileMissing = options.reconcileMissing !== false && !hasNarrowingFilter(options);
  const maxReconcileLookups = Math.max(
    1,
    Math.floor(options.maxReconcileLookups ?? DEFAULT_MAX_RECONCILE_LOOKUPS_PER_DAY),
  );
  const days: ProductionSyncDayResult[] = [];
  const totals = {
    total_received: 0,
    inserted: 0,
    updated: 0,
    duplicate: 0,
    error: 0,
    reconciled: 0,
    unconfirmed_missing: 0,
    total_days_synced: 0,
    warning_days: 0,
  };

  for (const date of dates) {
    const day: ProductionSyncDayResult = {
      date,
      received: 0,
      inserted: 0,
      updated: 0,
      duplicate: 0,
      error: 0,
      reconciled: 0,
      unconfirmed_missing: 0,
    };

    try {
      const dayPeriodLocked = await isPeriodLockedCached(date.slice(0, 7));
      if (dayPeriodLocked) {
        if (options.logProgress !== false) {
          console.log(`[sync:prod] date=${date} skipped (period ${date.slice(0, 7)} locked)`);
        }
        days.push(day);
        continue;
      }

      const response = await fetchBookings({ ...baseFilters, date, limit });
      const items = extractBookingItems(response.data);
      day.received = items.length;
      totals.total_received += day.received;
      totals.total_days_synced += 1;

      if (day.received >= limit) {
        day.warning = INCOMPLETE_DAY_WARNING;
        totals.warning_days += 1;
      }

      if (options.saveSamples === true) {
        await saveProductionListBookingsSample(date, response, {
          received: day.received,
          warning: day.warning,
        });
      }

      // Guard against cross-month reschedules moving an existing booking OUT of
      // a locked omzet period (or writing an item into a locked target period).
      const liveIds = items
        .map((item) => String(item.booking_id ?? "").trim())
        .filter(Boolean);
      const existingPeriods = liveIds.length > 0 ? await findExistingPeriods(liveIds) : new Map<string, string>();
      const writableItems: Record<string, unknown>[] = [];
      for (const item of items) {
        const id = String(item.booking_id ?? "").trim();
        const existingPeriod = id ? existingPeriods.get(id) : undefined;
        if (existingPeriod && (await isPeriodLockedCached(existingPeriod))) {
          continue;
        }
        const itemPeriod = String(item.date ?? "").trim().slice(0, 7);
        if (itemPeriod && (await isPeriodLockedCached(itemPeriod))) {
          continue;
        }
        writableItems.push(item);
      }

      const importResult = await upsertItems(writableItems);
      applyImportResult(day, totals, importResult);

      // AYO tidak mengirim webhook saat booking di-reschedule ke tanggal lain.
      // Bila daftar harian ini lengkap (< limit & tanpa filter penyempit), cek
      // booking aktif di MongoDB untuk tanggal ini yang hilang dari respons AYO,
      // lalu verifikasi ulang per booking_id agar jadwal barunya langsung terupdate.
      if (canReconcileMissing && !day.warning) {
        const missingCandidates = (await findMissingLocal(date, liveIds)).filter(
          (doc) => Boolean(doc.booking_id) && !isCancelledTransaction(doc),
        );
        if (missingCandidates.length > 0) {
          if (missingCandidates.length > maxReconcileLookups && options.logProgress !== false) {
            console.warn(
              `[sync:prod] date=${date} missingCandidates=${missingCandidates.length} exceeds maxReconcileLookups=${maxReconcileLookups}; remaining will be checked next run`,
            );
          }
          const batch = missingCandidates.slice(0, maxReconcileLookups);
          type LookupOutcome =
            | { kind: "matched"; items: Record<string, unknown>[] }
            | { kind: "unconfirmed"; bookingId: string }
            | { kind: "error"; message: string };
          const outcomes = new Array<LookupOutcome>(batch.length);
          let nextIndex = 0;
          const workerCount = Math.min(RECONCILE_LOOKUP_CONCURRENCY, batch.length);

          await Promise.all(
            Array.from({ length: workerCount }, async () => {
              while (true) {
                const index = nextIndex;
                nextIndex += 1;
                if (index >= batch.length) break;
                const candidateId = batch[index].booking_id.trim();
                try {
                  let lookup = await fetchBookings({ booking_id: candidateId, limit });
                  let matched = extractBookingItems(lookup.data).filter(
                    (item) => String(item.booking_id ?? "").trim() === candidateId,
                  );
                  if (!matched.length) {
                    lookup = await fetchBookings({
                      booking_id: candidateId,
                      status: "CANCELLED",
                      limit,
                    });
                    matched = extractBookingItems(lookup.data).filter(
                      (item) => String(item.booking_id ?? "").trim() === candidateId,
                    );
                  }
                  if (!matched.length) {
                    outcomes[index] = { kind: "unconfirmed", bookingId: candidateId };
                    continue;
                  }
                  const unlocked: Record<string, unknown>[] = [];
                  for (const freshItem of matched) {
                    const destPeriod = String(freshItem.date ?? "").trim().slice(0, 7);
                    if (destPeriod && (await isPeriodLockedCached(destPeriod))) {
                      continue;
                    }
                    unlocked.push(freshItem);
                  }
                  outcomes[index] = { kind: "matched", items: unlocked };
                } catch (lookupError) {
                  outcomes[index] = {
                    kind: "error",
                    message: lookupError instanceof Error ? lookupError.message : "Reconcile lookup failed",
                  };
                }
              }
            }),
          );

          const reconciledItems: Record<string, unknown>[] = [];
          for (const outcome of outcomes) {
            if (!outcome) continue;
            if (outcome.kind === "unconfirmed") {
              day.unconfirmed_missing += 1;
              totals.unconfirmed_missing += 1;
              if (options.logProgress !== false) {
                console.warn(
                  `[sync:prod] date=${date} unconfirmed_missing booking_id=${outcome.bookingId}`,
                );
              }
            } else if (outcome.kind === "error") {
              day.error += 1;
              totals.error += 1;
              day.error_message = day.error_message ? `${day.error_message}; ${outcome.message}` : outcome.message;
            } else {
              reconciledItems.push(...outcome.items);
            }
          }

          if (reconciledItems.length > 0) {
            const reconcileResult = await upsertItems(reconciledItems);
            applyImportResult(day, totals, reconcileResult);
            const actualReconciled = reconcileResult.inserted + reconcileResult.updated;
            day.reconciled += actualReconciled;
            totals.reconciled += actualReconciled;
          }
        }
      }
    } catch (error) {
      day.error += 1;
      totals.error += 1;
      day.error_message = error instanceof Error ? error.message : "Unknown daily sync error";
    }

    days.push(day);
    if (options.logProgress !== false) logDailyProgress(day);
  }

  const result: ProductionSyncResult = {
    ...totals,
    message: buildSyncMessage(totals),
    recordsProcessed: totals.total_received,
    days,
  };

  const failedMessages = days
    .filter((day) => day.error > 0 && day.error_message)
    .map((day) => `${day.date}: ${day.error_message}`);
  const allDaysFailed = totals.error > 0 && totals.total_days_synced === 0;

  const errorMessage = failedMessages.length
    ? failedMessages.slice(0, 3).join("; ")
    : allDaysFailed
      ? result.message || "Seluruh hari sinkronisasi AYO gagal."
      : undefined;

  await writeLog({
    type: options.type || "manual",
    status: allDaysFailed ? "failed" : totals.error ? "partial" : "success",
    message: result.message,
    errorMessage,
    recordsProcessed: result.recordsProcessed,
    startedAt,
    inserted: result.inserted,
    updated: result.updated,
    duplicate: result.duplicate,
    error: result.error,
    totalReceived: result.total_received,
    totalDaysSynced: result.total_days_synced,
    warningDays: result.warning_days,
  });

  return result;
}

function resolveSyncDates(options: ProductionListBookingsSyncOptions) {
  if (options.date) return [validateDate(options.date, "date")];

  const shouldUseDefaultRange = !options.start_date && !options.end_date && !options.booking_id;
  const startDate = shouldUseDefaultRange ? monthStartJakarta() : options.start_date || options.end_date;
  const endDate = shouldUseDefaultRange ? todayJakarta() : options.end_date || options.start_date;

  if (!startDate || !endDate) {
    throw new Error("start_date and end_date are required for range sync.");
  }

  return listDateRange(validateDate(startDate, "start_date"), validateDate(endDate, "end_date"));
}

function toDailyListBookingFilters(options: ProductionListBookingsSyncOptions, limit: number): AyoBookingPayload {
  return {
    ...(options.booking_id ? { booking_id: options.booking_id } : {}),
    ...(options.field_name ? { field_name: options.field_name } : {}),
    ...(options.start_time ? { start_time: options.start_time } : {}),
    ...(options.end_time ? { end_time: options.end_time } : {}),
    ...(options.booking_source ? { booking_source: options.booking_source } : {}),
    ...(options.status ? { status: options.status } : {}),
    limit,
  };
}

function applyImportResult(
  day: ProductionSyncDayResult,
  totals: Omit<ProductionSyncResult, "message" | "recordsProcessed" | "days">,
  result: BookingImportResult,
) {
  day.inserted += result.inserted;
  day.updated += result.updated;
  day.duplicate += result.duplicate;
  day.error += result.error;
  totals.inserted += result.inserted;
  totals.updated += result.updated;
  totals.duplicate += result.duplicate;
  totals.error += result.error;
}

function extractBookingItems(payload: unknown): Record<string, unknown>[] {
  if (Array.isArray(payload)) return payload.filter(isRecord);
  if (!isRecord(payload)) return [];

  const candidates = [
    payload.data,
    payload.booking,
    payload.bookings,
    payload.order,
    payload.orders,
    payload.transaction,
    payload.transactions,
  ];

  for (const candidate of candidates) {
    if (Array.isArray(candidate)) return candidate.filter(isRecord);
    if (isRecord(candidate)) return [candidate];
  }

  return [payload];
}

async function saveProductionListBookingsSample(
  date: string,
  response: unknown,
  metadata: { received: number; warning?: string },
) {
  const sampleDir = path.join(process.cwd(), "samples", "production", "list-bookings");
  await mkdir(sampleDir, { recursive: true });
  await writeFile(
    path.join(sampleDir, `${date}.json`),
    `${JSON.stringify(
      sanitizeSample({
        endpoint: "production/list-bookings",
        date,
        ...metadata,
        response,
      }),
      null,
      2,
    )}\n`,
  );
}

function sanitizeSample(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sanitizeSample);
  if (!isRecord(value)) return value;

  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !isSensitiveKey(key))
      .map(([key, nestedValue]) => [key, sanitizeSample(nestedValue)]),
  );
}

function isSensitiveKey(key: string) {
  return ["token", "signature", "private_key", "privatekey", "api_key", "apikey", "authorization", "secret"].includes(
    key.toLowerCase(),
  );
}

function logDailyProgress(day: ProductionSyncDayResult) {
  const parts = [
    `[sync:prod] date=${day.date}`,
    `received=${day.received}`,
    `inserted=${day.inserted}`,
    `updated=${day.updated}`,
    `duplicate=${day.duplicate}`,
    `error=${day.error}`,
  ];

  if (day.reconciled > 0) parts.push(`reconciled=${day.reconciled}`);
  if (day.unconfirmed_missing > 0) parts.push(`unconfirmed_missing=${day.unconfirmed_missing}`);
  if (day.warning) parts.push(`warning="${day.warning}"`);
  if (day.error_message) parts.push(`message="${day.error_message}"`);

  console.log(parts.join(" "));
}

function buildSyncMessage(totals: {
  total_received: number;
  inserted: number;
  updated: number;
  duplicate: number;
  reconciled: number;
  unconfirmed_missing: number;
  warning_days: number;
}) {
  const parts = [
    "daily split sync completed",
    `total received ${totals.total_received}`,
    `inserted ${totals.inserted}`,
    `updated ${totals.updated}`,
    `duplicate ${totals.duplicate}`,
  ];
  if (totals.reconciled > 0) parts.push(`reconciled ${totals.reconciled}`);
  if (totals.unconfirmed_missing > 0) parts.push(`unconfirmed missing ${totals.unconfirmed_missing}`);
  parts.push(`warning days ${totals.warning_days}`);
  return parts.join("; ");
}

function listDateRange(startDate: string, endDate: string) {
  if (startDate > endDate) {
    throw new Error("start_date must be before or equal to end_date");
  }

  const dates: string[] = [];
  const cursor = parseDateOnly(startDate);
  const end = parseDateOnly(endDate);
  const maxDays = Number(process.env.AYO_SYNC_MAX_DAYS || 62);

  while (cursor <= end) {
    if (dates.length >= maxDays) {
      throw new Error(`Date range is too large. Max ${maxDays} days per sync.`);
    }

    dates.push(formatDateOnly(cursor));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }

  return dates;
}

function validateDate(value: string, name: string) {
  if (!DATE_PATTERN.test(value)) throw new Error(`${name} must use YYYY-MM-DD format.`);
  return value;
}

function parseDateOnly(value: string) {
  const [year, month, day] = value.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day));
}

function formatDateOnly(value: Date) {
  return value.toISOString().slice(0, 10);
}

function todayJakarta() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Jakarta",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

function monthStartJakarta() {
  const today = todayJakarta();
  return `${today.slice(0, 7)}-01`;
}

function normalizeLimit(value: number | undefined) {
  if (!value) return DEFAULT_LIST_BOOKINGS_LIMIT;
  if (!Number.isFinite(value) || value <= 0) return DEFAULT_LIST_BOOKINGS_LIMIT;
  return Math.floor(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
