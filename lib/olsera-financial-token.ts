import "server-only";
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { resolveAuthSecret } from "./auth-secret";

const CREDENTIAL_DOC_ID = "olsera-financial" as const;
const RENEW_LOCK_DOC_ID = "olsera-financial-token-renew" as const;
const RENEW_LOCK_TTL_MS = 30_000;
const MEMORY_CACHE_TTL_MS = 60_000;
const OAUTH_TIMEOUT_MS = 12_000;

export const DEFAULT_AUTO_RENEW_THRESHOLD_DAYS = 5;

export type OlseraTokenSource = "oauth-refresh" | "oauth-password" | "manual-admin" | "env";

export type EncryptedPayload = {
  v: 1;
  iv: string;
  tag: string;
  data: string;
};

export type StoredOlseraCredentialDoc = {
  _id: typeof CREDENTIAL_DOC_ID;
  accessTokenEnc?: EncryptedPayload | null;
  refreshTokenEnc?: EncryptedPayload | null;
  expiresAt?: Date | null;
  source?: Exclude<OlseraTokenSource, "env"> | null;
  renewedAt?: Date | null;
  updatedBy?: string | null;
  lastRenewAttemptAt?: Date | null;
  lastRenewError?: string | null;
  updatedAt?: Date | null;
};

export type OlseraTokenMetadata = {
  configured: boolean;
  source: OlseraTokenSource | "none";
  expiresAt: string | null;
  remainingDays: number | null;
  autoRenewConfigured: boolean;
  autoRenewModes: Array<"refresh_token" | "password">;
  lastRenewedAt: string | null;
  lastRenewAttemptAt: string | null;
  lastRenewError: string | null;
  updatedBy: string | null;
};

export type TokenStoreAdapter = {
  loadCredential(): Promise<StoredOlseraCredentialDoc | null>;
  saveCredential(patch: Partial<StoredOlseraCredentialDoc>): Promise<void>;
  acquireRenewLock(runId: string, now: Date): Promise<boolean>;
  releaseRenewLock(runId: string): Promise<void>;
};

let memoryCache: { token: string; expiresAt: Date | null; source: OlseraTokenSource; renewedAt: Date | null; loadedAt: number } | null = null;

export function clearOlseraFinancialTokenCache(): void {
  memoryCache = null;
}

export function decodeJwtExpiry(token: string | null | undefined): Date | null {
  const trimmed = token?.trim();
  if (!trimmed) return null;
  const parts = trimmed.split(".");
  if (parts.length !== 3) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1].replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8")) as { exp?: unknown };
    const exp = Number(payload.exp);
    return Number.isFinite(exp) ? new Date(exp * 1000) : null;
  } catch {
    return null;
  }
}

function deriveEncryptionKey(env: Record<string, string | undefined> = process.env): Buffer {
  const raw = env.OLSERA_TOKEN_ENCRYPTION_KEY?.trim() || resolveAuthSecret(env);
  return createHash("sha256").update(`ayosera:olsera-token:v1:${raw}`).digest();
}

export function encryptSecret(plain: string, env: Record<string, string | undefined> = process.env): EncryptedPayload {
  const key = deriveEncryptionKey(env);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    v: 1,
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    data: encrypted.toString("base64"),
  };
}

export function decryptSecret(payload: EncryptedPayload | null | undefined, env: Record<string, string | undefined> = process.env): string | null {
  if (!payload || payload.v !== 1 || !payload.iv || !payload.tag || !payload.data) return null;
  try {
    const key = deriveEncryptionKey(env);
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(payload.iv, "base64"));
    decipher.setAuthTag(Buffer.from(payload.tag, "base64"));
    const plain = Buffer.concat([decipher.update(Buffer.from(payload.data, "base64")), decipher.final()]);
    return plain.toString("utf8");
  } catch {
    return null;
  }
}

export function autoRenewThresholdDays(env: Record<string, string | undefined> = process.env): number {
  const parsed = Number(env.OLSERA_TOKEN_AUTO_RENEW_DAYS);
  if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 25) return Math.floor(parsed);
  return DEFAULT_AUTO_RENEW_THRESHOLD_DAYS;
}

export function getAutoRenewCapabilities(
  storedRefreshToken: string | null,
  env: Record<string, string | undefined> = process.env,
): { configured: boolean; modes: Array<"refresh_token" | "password"> } {
  const hasBase = Boolean((env.OLSERA_INTERNAL_OAUTH_URL || env.OLSERA_INTERNAL_BASE_URL)?.trim());
  const hasClient = Boolean(env.OLSERA_INTERNAL_OAUTH_CLIENT_ID?.trim() && env.OLSERA_INTERNAL_OAUTH_CLIENT_SECRET?.trim());
  if (!hasBase || !hasClient) return { configured: false, modes: [] };
  const modes: Array<"refresh_token" | "password"> = [];
  if (storedRefreshToken?.trim() || env.OLSERA_INTERNAL_REFRESH_TOKEN?.trim()) modes.push("refresh_token");
  if (env.OLSERA_INTERNAL_USERNAME?.trim() && env.OLSERA_INTERNAL_PASSWORD?.trim()) modes.push("password");
  return { configured: modes.length > 0, modes };
}

/** Pilih token dengan masa berlaku paling jauh antara DB terenkripsi dan env server. */
export function pickPreferredToken(
  dbToken: { token: string; expiresAt: Date | null; source: Exclude<OlseraTokenSource, "env"> } | null,
  envTokenRaw: string | undefined,
): { token: string; expiresAt: Date | null; source: OlseraTokenSource } | null {
  const envTrimmed = envTokenRaw?.trim() || "";
  const envCandidate = envTrimmed
    ? { token: envTrimmed, expiresAt: decodeJwtExpiry(envTrimmed), source: "env" as const }
    : null;

  if (!dbToken && !envCandidate) return null;
  if (dbToken && !envCandidate) return dbToken;
  if (!dbToken && envCandidate) return envCandidate;

  const dbExp = dbToken!.expiresAt?.getTime() ?? 0;
  const envExp = envCandidate!.expiresAt?.getTime() ?? 0;
  return dbExp >= envExp ? dbToken! : envCandidate!;
}

export function needsAutoRenewal(expiresAt: Date | null, now: Date, thresholdDays: number): boolean {
  if (!expiresAt) return false;
  const remainingMs = expiresAt.getTime() - now.getTime();
  return remainingMs <= thresholdDays * 86_400_000;
}

function defaultMongoStore(): TokenStoreAdapter {
  return {
    async loadCredential() {
      const { getDb, withMongo } = await import("./mongodb");
      return withMongo(async () => {
        const col = (await getDb()).collection<StoredOlseraCredentialDoc>("olsera_internal_credentials");
        return col.findOne({ _id: CREDENTIAL_DOC_ID });
      });
    },
    async saveCredential(patch) {
      const { getDb, withMongo } = await import("./mongodb");
      await withMongo(async () => {
        const col = (await getDb()).collection<StoredOlseraCredentialDoc>("olsera_internal_credentials");
        await col.updateOne(
          { _id: CREDENTIAL_DOC_ID },
          { $set: { ...patch, updatedAt: new Date() } },
          { upsert: true },
        );
      });
    },
    async acquireRenewLock(runId, now) {
      const { getDb, withMongo } = await import("./mongodb");
      return withMongo(async () => {
        const col = (await getDb()).collection<{ _id: string; runId: string; lockedUntil: Date }>("olsera_internal_credentials");
        try {
          const updated = await col.findOneAndUpdate(
            { _id: RENEW_LOCK_DOC_ID, $or: [{ lockedUntil: { $lte: now } }, { lockedUntil: { $exists: false } }] },
            { $set: { runId, lockedUntil: new Date(now.getTime() + RENEW_LOCK_TTL_MS) } },
            { upsert: true, returnDocument: "after" },
          );
          return Boolean(updated && updated.runId === runId);
        } catch (error) {
          if (error && typeof error === "object" && "code" in error && (error as { code?: number }).code === 11000) {
            return false;
          }
          throw error;
        }
      });
    },
    async releaseRenewLock(runId) {
      const { getDb, withMongo } = await import("./mongodb");
      await withMongo(async () => {
        const col = (await getDb()).collection<{ _id: string; runId: string; lockedUntil: Date }>("olsera_internal_credentials");
        await col.updateOne({ _id: RENEW_LOCK_DOC_ID, runId }, { $set: { lockedUntil: new Date(0) } });
      });
    },
  };
}

function resolveOAuthTokenEndpoint(env: Record<string, string | undefined>): string | null {
  const explicit = env.OLSERA_INTERNAL_OAUTH_URL?.trim();
  if (explicit) return explicit;
  const base = env.OLSERA_INTERNAL_BASE_URL?.trim();
  if (!base) return null;
  return `${base.replace(/\/+$/, "")}/oauth/token`;
}

type OAuthTokenResponse = {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  error?: string;
  error_description?: string;
  message?: string;
};

async function requestOAuthToken(
  endpoint: string,
  payload: Record<string, string | number>,
  fetchImpl: typeof fetch,
): Promise<{ ok: true; accessToken: string; refreshToken: string | null; expiresAt: Date | null } | { ok: false; error: string }> {
  try {
    const response = await fetchImpl(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(payload),
      cache: "no-store",
      signal: AbortSignal.timeout(OAUTH_TIMEOUT_MS),
    });
    const body = (await response.json().catch(() => ({}))) as OAuthTokenResponse;
    if (!response.ok || !body.access_token) {
      const reason = body.error || `HTTP_${response.status}`;
      return { ok: false, error: `Pembaruan OAuth Olsera ditolak (${reason}).` };
    }
    const jwtExp = decodeJwtExpiry(body.access_token);
    const expiresAt = jwtExp ?? (typeof body.expires_in === "number" && body.expires_in > 0 ? new Date(Date.now() + body.expires_in * 1000) : null);
    return {
      ok: true,
      accessToken: body.access_token.trim(),
      refreshToken: body.refresh_token?.trim() || null,
      expiresAt,
    };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? `Gagal menghubungi server OAuth Olsera: ${error.name}` : "Gagal menghubungi server OAuth Olsera." };
  }
}

export type RenewTokenResult =
  | { ok: true; source: "oauth-refresh" | "oauth-password"; expiresAt: string | null; remainingDays: number | null }
  | { ok: false; reason: "not-configured" | "locked" | "oauth-failed"; error: string };

export async function renewOlseraFinancialToken(options: {
  force?: boolean;
  env?: Record<string, string | undefined>;
  store?: TokenStoreAdapter;
  fetchImpl?: typeof fetch;
  now?: Date;
} = {}): Promise<RenewTokenResult> {
  const env = options.env ?? process.env;
  const store = options.store ?? defaultMongoStore();
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? new Date();

  const endpoint = resolveOAuthTokenEndpoint(env);
  const clientIdRaw = env.OLSERA_INTERNAL_OAUTH_CLIENT_ID?.trim();
  const clientSecret = env.OLSERA_INTERNAL_OAUTH_CLIENT_SECRET?.trim();

  let storedDoc: StoredOlseraCredentialDoc | null = null;
  try {
    storedDoc = await store.loadCredential();
  } catch {
    storedDoc = null;
  }

  const storedRefreshToken = decryptSecret(storedDoc?.refreshTokenEnc, env) || env.OLSERA_INTERNAL_REFRESH_TOKEN?.trim() || null;
  const capabilities = getAutoRenewCapabilities(storedRefreshToken, env);
  if (!endpoint || !clientIdRaw || !clientSecret || !capabilities.configured) {
    return {
      ok: false,
      reason: "not-configured",
      error: "Kredensial pembaruan otomatis Olsera (OLSERA_INTERNAL_OAUTH_CLIENT_ID/SECRET dan refresh token atau username/password) belum dikonfigurasi.",
    };
  }

  const runId = randomUUID();
  const acquired = await store.acquireRenewLock(runId, now).catch(() => false);
  if (!acquired) {
    return { ok: false, reason: "locked", error: "Pembaruan token Olsera sedang berlangsung di proses lain." };
  }

  const clientId = /^\d+$/.test(clientIdRaw) ? Number(clientIdRaw) : clientIdRaw;
  try {
    let lastError = "Pembaruan token Olsera gagal.";

    // 1. Prioritaskan refresh_token (tidak mengirim password bila refresh token masih aktif).
    if (storedRefreshToken) {
      const refreshed = await requestOAuthToken(
        endpoint,
        {
          grant_type: "refresh_token",
          refresh_token: storedRefreshToken,
          client_id: clientId,
          client_secret: clientSecret,
        },
        fetchImpl,
      );
      if (refreshed.ok) {
        const remainingDays = refreshed.expiresAt ? Math.ceil((refreshed.expiresAt.getTime() - now.getTime()) / 86_400_000) : null;
        await store.saveCredential({
          accessTokenEnc: encryptSecret(refreshed.accessToken, env),
          ...(refreshed.refreshToken ? { refreshTokenEnc: encryptSecret(refreshed.refreshToken, env) } : {}),
          expiresAt: refreshed.expiresAt,
          source: "oauth-refresh",
          renewedAt: now,
          lastRenewAttemptAt: now,
          lastRenewError: null,
          updatedBy: "auto-renew",
        });
        memoryCache = { token: refreshed.accessToken, expiresAt: refreshed.expiresAt, source: "oauth-refresh", renewedAt: now, loadedAt: Date.now() };
        return { ok: true, source: "oauth-refresh", expiresAt: refreshed.expiresAt?.toISOString() ?? null, remainingDays };
      }
      lastError = refreshed.error;
    }

    // 2. Fallback ke password grant menggunakan akun khusus lihat-laporan bila tersedia.
    const username = env.OLSERA_INTERNAL_USERNAME?.trim();
    const password = env.OLSERA_INTERNAL_PASSWORD?.trim();
    if (username && password) {
      const loggedIn = await requestOAuthToken(
        endpoint,
        {
          grant_type: "password",
          username,
          password,
          client_id: clientId,
          client_secret: clientSecret,
        },
        fetchImpl,
      );
      if (loggedIn.ok) {
        const remainingDays = loggedIn.expiresAt ? Math.ceil((loggedIn.expiresAt.getTime() - now.getTime()) / 86_400_000) : null;
        await store.saveCredential({
          accessTokenEnc: encryptSecret(loggedIn.accessToken, env),
          ...(loggedIn.refreshToken ? { refreshTokenEnc: encryptSecret(loggedIn.refreshToken, env) } : {}),
          expiresAt: loggedIn.expiresAt,
          source: "oauth-password",
          renewedAt: now,
          lastRenewAttemptAt: now,
          lastRenewError: null,
          updatedBy: "auto-renew",
        });
        memoryCache = { token: loggedIn.accessToken, expiresAt: loggedIn.expiresAt, source: "oauth-password", renewedAt: now, loadedAt: Date.now() };
        return { ok: true, source: "oauth-password", expiresAt: loggedIn.expiresAt?.toISOString() ?? null, remainingDays };
      }
      lastError = loggedIn.error;
    }

    await store.saveCredential({ lastRenewAttemptAt: now, lastRenewError: lastError }).catch(() => undefined);
    return { ok: false, reason: "oauth-failed", error: lastError };
  } finally {
    await store.releaseRenewLock(runId).catch(() => undefined);
  }
}

/**
 * Mengambil token aktif Laporan Keuangan Olsera (prioritas: token dengan `exp` paling baru
 * antara MongoDB terenkripsi dan env `OLSERA_INTERNAL_TOKEN`). Bila token mendekati kedaluwarsa
 * atau sudah habis dan kredensial OAuth tersedia, otomatis memperbarui token sebelum mengembalikannya.
 */
export async function getActiveOlseraFinancialToken(options: {
  allowAutoRenew?: boolean;
  preferDb?: boolean;
  env?: Record<string, string | undefined>;
  store?: TokenStoreAdapter;
  fetchImpl?: typeof fetch;
  now?: Date;
} = {}): Promise<{ token: string; expiresAt: Date | null; source: OlseraTokenSource; renewedAt: Date | null } | null> {
  const env = options.env ?? process.env;
  const now = options.now ?? new Date();
  const thresholdDays = autoRenewThresholdDays(env);
  const usingDefaultDeps = !options.env && !options.store && !options.fetchImpl && !options.now;

  if (
    usingDefaultDeps &&
    !options.preferDb &&
    memoryCache &&
    Date.now() - memoryCache.loadedAt < MEMORY_CACHE_TTL_MS &&
    !needsAutoRenewal(memoryCache.expiresAt, now, thresholdDays)
  ) {
    return { token: memoryCache.token, expiresAt: memoryCache.expiresAt, source: memoryCache.source, renewedAt: memoryCache.renewedAt };
  }

  const store = options.store ?? defaultMongoStore();
  let storedDoc: StoredOlseraCredentialDoc | null = null;
  try {
    storedDoc = await store.loadCredential();
  } catch {
    // Tetap jatuh ke env agar tidak melumpuhkan sistem bila koleksi belum siap / test tanpa DB.
    storedDoc = null;
  }

  const dbAccess = decryptSecret(storedDoc?.accessTokenEnc, env);
  const dbCandidate = dbAccess
    ? {
        token: dbAccess,
        expiresAt: decodeJwtExpiry(dbAccess) ?? storedDoc?.expiresAt ?? null,
        source: (storedDoc?.source ?? "manual-admin") as Exclude<OlseraTokenSource, "env">,
      }
    : null;

  const picked = options.preferDb && dbCandidate ? dbCandidate : pickPreferredToken(dbCandidate, env.OLSERA_INTERNAL_TOKEN);
  let active: { token: string; expiresAt: Date | null; source: OlseraTokenSource; renewedAt: Date | null } | null = picked
    ? { ...picked, renewedAt: picked.source === "env" ? null : (storedDoc?.renewedAt ?? null) }
    : null;

  if (
    options.allowAutoRenew !== false &&
    (!active || needsAutoRenewal(active.expiresAt, now, thresholdDays))
  ) {
    const renewed = await renewOlseraFinancialToken({ env, store, fetchImpl: options.fetchImpl, now });
    if (renewed.ok) {
      const reloaded = await store.loadCredential().catch(() => null);
      const freshAccess = decryptSecret(reloaded?.accessTokenEnc, env);
      if (freshAccess) {
        active = {
          token: freshAccess,
          expiresAt: decodeJwtExpiry(freshAccess) ?? reloaded?.expiresAt ?? null,
          source: renewed.source,
          renewedAt: reloaded?.renewedAt ?? now,
        };
      }
    }
  }

  if (active && usingDefaultDeps) {
    memoryCache = { ...active, loadedAt: Date.now() };
  }
  return active;
}

export async function saveManualOlseraFinancialToken(input: {
  accessToken: string;
  refreshToken?: string;
  updatedBy: string;
  env?: Record<string, string | undefined>;
  store?: TokenStoreAdapter;
  now?: Date;
}): Promise<{ expiresAt: string | null; remainingDays: number | null }> {
  const env = input.env ?? process.env;
  const store = input.store ?? defaultMongoStore();
  const now = input.now ?? new Date();
  const cleanAccess = input.accessToken.trim().replace(/^Bearer\s+/i, "");
  const expiresAt = decodeJwtExpiry(cleanAccess);

  await store.saveCredential({
    accessTokenEnc: encryptSecret(cleanAccess, env),
    ...(input.refreshToken?.trim() ? { refreshTokenEnc: encryptSecret(input.refreshToken.trim(), env) } : {}),
    expiresAt,
    source: "manual-admin",
    renewedAt: now,
    lastRenewError: null,
    updatedBy: input.updatedBy,
  });

  if (!input.env && !input.store) {
    memoryCache = { token: cleanAccess, expiresAt, source: "manual-admin", renewedAt: now, loadedAt: Date.now() };
  }
  const remainingDays = expiresAt ? Math.ceil((expiresAt.getTime() - now.getTime()) / 86_400_000) : null;
  return { expiresAt: expiresAt?.toISOString() ?? null, remainingDays };
}

export async function getOlseraFinancialTokenMetadata(options: {
  env?: Record<string, string | undefined>;
  store?: TokenStoreAdapter;
  now?: Date;
} = {}): Promise<OlseraTokenMetadata> {
  const env = options.env ?? process.env;
  const store = options.store ?? defaultMongoStore();
  const now = options.now ?? new Date();

  const storedDoc = await store.loadCredential().catch(() => null);
  const dbAccess = decryptSecret(storedDoc?.accessTokenEnc, env);
  const dbRefresh = decryptSecret(storedDoc?.refreshTokenEnc, env);
  const dbCandidate = dbAccess
    ? {
        token: dbAccess,
        expiresAt: decodeJwtExpiry(dbAccess) ?? storedDoc?.expiresAt ?? null,
        source: (storedDoc?.source ?? "manual-admin") as Exclude<OlseraTokenSource, "env">,
      }
    : null;
  const active = pickPreferredToken(dbCandidate, env.OLSERA_INTERNAL_TOKEN);
  const capabilities = getAutoRenewCapabilities(dbRefresh, env);
  const remainingDays = active?.expiresAt ? Math.ceil((active.expiresAt.getTime() - now.getTime()) / 86_400_000) : null;

  return {
    configured: Boolean(active),
    source: active?.source ?? "none",
    expiresAt: active?.expiresAt?.toISOString() ?? null,
    remainingDays,
    autoRenewConfigured: capabilities.configured,
    autoRenewModes: capabilities.modes,
    lastRenewedAt: storedDoc?.renewedAt?.toISOString() ?? null,
    lastRenewAttemptAt: storedDoc?.lastRenewAttemptAt?.toISOString() ?? null,
    lastRenewError: storedDoc?.lastRenewError ?? null,
    updatedBy: storedDoc?.updatedBy ?? null,
  };
}
