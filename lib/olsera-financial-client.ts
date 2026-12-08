import "server-only";
import { mapFinancialError, validatePeriod } from "./olsera-financial-core";
import { getActiveOlseraFinancialToken, renewOlseraFinancialToken } from "./olsera-financial-token";

export type FinancialResource = "list" | "balancenew" | "gainloss" | "cashflowstatement" | "ledger2" | "ledger/detail";

export class FinancialClientError extends Error {
  constructor(public readonly safe: { status: string; message: string }) {
    super(safe.message);
  }
}

/** Timeout maksimum SATU request Olsera — konstanta terpusat (Phase 3C.5.1), dipakai juga oleh lib/olsera-financial-sync.ts untuk menghitung margin aman sebelum deadline invocation cron. */
export const FINANCIAL_REQUEST_TIMEOUT_MS = 10_000;
const MAX_ACCOUNT_LIST_PAGES = 20;

function baseConfig() {
  return {
    base: process.env.OLSERA_INTERNAL_BASE_URL,
    storeId: process.env.OLSERA_INTERNAL_STORE_ID,
    slug: process.env.OLSERA_INTERNAL_STORE_SLUG,
  };
}

function ensureBaseConfig() {
  const c = baseConfig();
  if (!c.base || !c.storeId || !c.slug) {
    throw new FinancialClientError({ status: "not-configured", message: "Koneksi laporan keuangan Olsera belum dikonfigurasi." });
  }
  return c as { base: string; storeId: string; slug: string };
}

export function buildFinancialUrl(resource: FinancialResource): string {
  const c = ensureBaseConfig();
  const base = c.base.replace(/\/+$/, "");
  const slug = c.slug.replace(/^\/+|\/+$/g, "");
  return `${base}/api/${slug}/admin/v1/id/account/${resource}`;
}

async function fetchWithBearer(resource: FinancialResource, params: Record<string, string>, bearerToken: string): Promise<Response> {
  const url = new URL(buildFinancialUrl(resource));
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FINANCIAL_REQUEST_TIMEOUT_MS);
  try {
    return await fetch(url, {
      headers: { Authorization: `Bearer ${bearerToken}`, Accept: "application/json" },
      signal: controller.signal,
      cache: "no-store",
    });
  } finally {
    clearTimeout(timer);
  }
}

async function request(resource: FinancialResource, params: Record<string, string>) {
  ensureBaseConfig();
  const active = await getActiveOlseraFinancialToken();
  if (!active?.token) {
    throw new FinancialClientError({ status: "not-configured", message: "Koneksi laporan keuangan Olsera belum dikonfigurasi." });
  }

  try {
    let response = await fetchWithBearer(resource, params, active.token);

    // Jika token ditolak dini (401), coba perbarui otomatis sekali lalu ulangi request.
    if (response.status === 401) {
      const renewed = await renewOlseraFinancialToken({ force: true });
      if (renewed.ok) {
        const refreshed = await getActiveOlseraFinancialToken({ allowAutoRenew: false, preferDb: true });
        if (refreshed?.token && refreshed.token !== active.token) {
          response = await fetchWithBearer(resource, params, refreshed.token);
        }
      }
    }

    if (!response.ok) throw new FinancialClientError(mapFinancialError(response.status));
    return await response.json();
  } catch (error) {
    if (error instanceof FinancialClientError) throw error;
    throw new FinancialClientError({ status: "unreachable", message: "Tidak dapat terhubung ke server Olsera." });
  }
}

/** Uji token kandidat langsung ke endpoint account/list tanpa menyimpannya. */
export async function testOlseraFinancialToken(candidateToken: string): Promise<{ ok: true } | { ok: false; status: string; message: string }> {
  try {
    ensureBaseConfig();
    const cleanToken = candidateToken.trim().replace(/^Bearer\s+/i, "");
    if (!cleanToken) return { ok: false, status: "invalid", message: "Token tidak boleh kosong." };
    const baseline = process.env.OLSERA_FINANCIAL_BASELINE_PERIOD || "2026-02";
    const match = /^(\d{4})-(\d{1,2})$/.exec(baseline);
    const year = match ? match[1] : String(new Date().getUTCFullYear());
    const month = match ? match[2] : "02";
    validatePeriod(year, month);
    const response = await fetchWithBearer("list", { year, month, page: "1" }, cleanToken);
    if (!response.ok) {
      const mapped = mapFinancialError(response.status);
      return { ok: false, status: mapped.status, message: mapped.message };
    }
    return { ok: true };
  } catch (error) {
    const safe = error instanceof FinancialClientError
      ? error.safe
      : { status: "unreachable", message: "Tidak dapat terhubung ke server Olsera." };
    return { ok: false, ...safe };
  }
}

export async function getFinancialStatus() {
  try {
    const baseline = process.env.OLSERA_FINANCIAL_BASELINE_PERIOD || "2026-02";
    const match = /^(\d{4})-(\d{1,2})$/.exec(baseline);
    if (!match) throw new FinancialClientError({ status: "not-configured", message: "Koneksi laporan keuangan Olsera belum dikonfigurasi." });
    const [, year, month] = match;
    validatePeriod(year, month);
    await request("list", { year, month, page: "1" });
    return { status: "connected", connected: true, message: "Koneksi Olsera tersedia." };
  } catch (error) {
    const safe = error instanceof FinancialClientError ? error.safe : { status: "unreachable", message: "Tidak dapat terhubung ke server Olsera." };
    return { ...safe, connected: false };
  }
}

export const getBalanceSheet = (period: string) => request("balancenew", { period, transaction: "0", store_id: ensureBaseConfig().storeId });
export const getProfitLoss = (period: string) => request("gainloss", { period, transaction: "0", store_id: ensureBaseConfig().storeId });
export const getCashFlow = (period: string) => request("cashflowstatement", { period, store_id: ensureBaseConfig().storeId });
export const getLedgerSummary = (period: string) => request("ledger2", { period, store_id: ensureBaseConfig().storeId });
export const getLedgerDetail = (period: string, accountCode: string, perPage = 5000) =>
  request("ledger/detail", {
    period,
    store_id: ensureBaseConfig().storeId,
    account_no: accountCode,
    sort_column: "transaction_date",
    sort_type: "asc",
    per_page: String(Math.min(Math.max(perPage, 1), 5000)),
  });

function extractLastPage(payload: unknown): number | null {
  if (!payload || typeof payload !== "object") return null;
  const record = payload as { meta?: { last_page?: unknown }; last_page?: unknown };
  const candidate = Number(record.meta?.last_page ?? record.last_page);
  return Number.isInteger(candidate) && candidate >= 1 ? Math.min(candidate, MAX_ACCOUNT_LIST_PAGES) : null;
}

/** Mengambil seluruh halaman daftar akun Olsera secara dinamis (tidak terkunci di 2 halaman). */
export async function getAccounts(year: number, month: number) {
  const firstPage = await request("list", { year: String(year), month: String(month), page: "1" });
  const lastPage = extractLastPage(firstPage);
  const totalPages = lastPage ?? 2;
  if (totalPages <= 1) return [firstPage];
  const rest = await Promise.all(
    Array.from({ length: totalPages - 1 }, (_, index) =>
      request("list", { year: String(year), month: String(month), page: String(index + 2) }),
    ),
  );
  return [firstPage, ...rest];
}
