import assert from "node:assert/strict";
import test from "node:test";
import {
  clearOlseraFinancialTokenCache,
  decodeJwtExpiry,
  decryptSecret,
  encryptSecret,
  getActiveOlseraFinancialToken,
  getOlseraFinancialTokenMetadata,
  needsAutoRenewal,
  pickPreferredToken,
  renewOlseraFinancialToken,
  saveManualOlseraFinancialToken,
  type StoredOlseraCredentialDoc,
  type TokenStoreAdapter,
} from "./olsera-financial-token.ts";
import { sendOperationalAlert } from "./alert-notifier.ts";

function fakeJwt(expSeconds: number): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({ aud: "2", exp: expSeconds })).toString("base64url");
  return `${header}.${payload}.sig`;
}

function memoryStore(initial: StoredOlseraCredentialDoc | null = null): { store: TokenStoreAdapter; getDoc: () => StoredOlseraCredentialDoc | null; lockHeld: { value: boolean } } {
  let doc: StoredOlseraCredentialDoc | null = initial;
  const lockHeld = { value: false };
  let holder: string | null = null;
  const store: TokenStoreAdapter = {
    async loadCredential() { return doc ? { ...doc } : null; },
    async saveCredential(patch) { doc = { _id: "olsera-financial", ...(doc ?? {}), ...patch }; },
    async acquireRenewLock(runId) {
      if (lockHeld.value) return false;
      lockHeld.value = true;
      holder = runId;
      return true;
    },
    async releaseRenewLock(runId) {
      if (holder === runId) {
        lockHeld.value = false;
        holder = null;
      }
    },
  };
  return { store, getDoc: () => doc, lockHeld };
}

const TEST_ENV = {
  BETTER_AUTH_SECRET: "test-encryption-secret-32-chars-minimum",
  OLSERA_INTERNAL_BASE_URL: "https://permissions-api-dash.olsera.co.id",
  OLSERA_INTERNAL_OAUTH_CLIENT_ID: "2",
  OLSERA_INTERNAL_OAUTH_CLIENT_SECRET: "test-client-secret",
  OLSERA_INTERNAL_USERNAME: "viewer@example.com",
  OLSERA_INTERNAL_PASSWORD: "viewer-password",
};

test("AES-256-GCM encrypt/decrypt round-trip dan menolak ciphertext rusak", () => {
  const plain = fakeJwt(1_900_000_000);
  const enc = encryptSecret(plain, TEST_ENV);
  assert.notEqual(enc.data, plain);
  assert.equal(decryptSecret(enc, TEST_ENV), plain);
  assert.equal(decryptSecret({ ...enc, tag: Buffer.alloc(16).toString("base64") }, TEST_ENV), null);
});

test("pickPreferredToken: memilih token dengan expiry paling baru antara DB dan env", () => {
  const older = fakeJwt(1_700_000_000);
  const newer = fakeJwt(1_800_000_000);
  const chosen1 = pickPreferredToken({ token: older, expiresAt: decodeJwtExpiry(older), source: "manual-admin" }, newer);
  assert.equal(chosen1?.source, "env");
  assert.equal(chosen1?.token, newer);

  const chosen2 = pickPreferredToken({ token: newer, expiresAt: decodeJwtExpiry(newer), source: "oauth-refresh" }, older);
  assert.equal(chosen2?.source, "oauth-refresh");
  assert.equal(chosen2?.token, newer);
});

test("needsAutoRenewal: memicu pembaruan saat sisa <= threshold hari atau sudah lewat", () => {
  const now = new Date("2026-12-05T00:00:00Z");
  assert.equal(needsAutoRenewal(new Date("2026-12-09T00:00:00Z"), now, 5), true);
  assert.equal(needsAutoRenewal(new Date("2026-12-15T00:00:00Z"), now, 5), false);
  assert.equal(needsAutoRenewal(new Date("2026-12-01T00:00:00Z"), now, 5), true);
});

test("renewOlseraFinancialToken: memprioritaskan refresh_token dan fallback ke password grant saat refresh ditolak", async () => {
  const now = new Date("2026-12-08T00:00:00Z");
  const freshExp = Math.floor(now.getTime() / 1000) + 30 * 86400;
  const freshJwt = fakeJwt(freshExp);
  const { store, getDoc } = memoryStore({
    _id: "olsera-financial",
    refreshTokenEnc: encryptSecret("old-refresh-token", TEST_ENV),
  });

  const calls: Array<Record<string, unknown>> = [];
  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    calls.push(body);
    if (body.grant_type === "refresh_token") {
      return new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
    }
    return new Response(JSON.stringify({ access_token: freshJwt, refresh_token: "new-refresh-token", expires_in: 2592000 }), { status: 200 });
  }) as typeof fetch;

  const result = await renewOlseraFinancialToken({ env: TEST_ENV, store, fetchImpl, now });
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.source, "oauth-password");
    assert.equal(result.remainingDays, 30);
  }
  assert.equal(calls.length, 2);
  assert.equal(calls[0].grant_type, "refresh_token");
  assert.equal(calls[1].grant_type, "password");
  assert.equal(decryptSecret(getDoc()?.accessTokenEnc, TEST_ENV), freshJwt);
  assert.equal(decryptSecret(getDoc()?.refreshTokenEnc, TEST_ENV), "new-refresh-token");
});

test("getActiveOlseraFinancialToken: otomatis memperbarui token env yang hampir habis (<= 5 hari)", async () => {
  clearOlseraFinancialTokenCache();
  const now = new Date("2026-12-08T00:00:00Z");
  const expiringEnvToken = fakeJwt(Math.floor(now.getTime() / 1000) + 1 * 86400);
  const renewedToken = fakeJwt(Math.floor(now.getTime() / 1000) + 30 * 86400);
  const { store } = memoryStore();

  const fetchImpl = (async () =>
    new Response(JSON.stringify({ access_token: renewedToken, refresh_token: "rt-1" }), { status: 200 })) as typeof fetch;

  const active = await getActiveOlseraFinancialToken({
    env: { ...TEST_ENV, OLSERA_INTERNAL_TOKEN: expiringEnvToken },
    store,
    fetchImpl,
    now,
  });
  assert.equal(active?.token, renewedToken);
  assert.equal(active?.source, "oauth-password");
});

test("saveManualOlseraFinancialToken & getOlseraFinancialTokenMetadata: tidak pernah membocorkan token mentah", async () => {
  const now = new Date("2026-12-08T00:00:00Z");
  const manualToken = fakeJwt(Math.floor(now.getTime() / 1000) + 25 * 86400);
  const { store } = memoryStore();
  await saveManualOlseraFinancialToken({
    accessToken: `Bearer ${manualToken}`,
    refreshToken: "manual-rt-secret",
    updatedBy: "supervisor@ayo.local",
    env: TEST_ENV,
    store,
    now,
  });

  const meta = await getOlseraFinancialTokenMetadata({ env: TEST_ENV, store, now });
  assert.equal(meta.configured, true);
  assert.equal(meta.source, "manual-admin");
  assert.equal(meta.remainingDays, 25);
  assert.equal(meta.updatedBy, "supervisor@ayo.local");
  const serialized = JSON.stringify(meta);
  assert.ok(!serialized.includes(manualToken));
  assert.ok(!serialized.includes("manual-rt-secret"));
});

test("sendOperationalAlert: sanitasi rahasia dan kirim ke Telegram + Webhook saat dikonfigurasi", async () => {
  const requests: Array<{ url: string; body: string }> = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    requests.push({ url: String(url), body: String(init?.body ?? "") });
    return new Response("ok", { status: 200 });
  }) as typeof fetch;

  const outcome = await sendOperationalAlert(
    {
      key: "test-alert",
      severity: "critical",
      title: "Uji Alert",
      message: "Error Bearer supersecret123 mongodb+srv://user:pass@host/db",
    },
    {
      env: {
        TELEGRAM_BOT_TOKEN: "123:abc",
        TELEGRAM_CHAT_ID: "999",
        ALERT_WEBHOOK_URL: "https://hooks.example.com/notify",
      },
      fetchImpl,
      skipCooldown: true,
    },
  );
  assert.equal(outcome.sent, true);
  assert.deepEqual(outcome.channels, ["telegram", "webhook"]);
  assert.equal(requests.length, 2);
  for (const req of requests) {
    assert.ok(!req.body.includes("supersecret123"));
    assert.ok(!req.body.includes("user:pass@host"));
  }
});

test("getActiveOlseraFinancialToken(preferDb: true): memakai token DB baru saat retry 401 meski env lama memiliki exp lebih jauh", async () => {
  const now = new Date("2026-12-08T00:00:00Z");
  const revokedEnvToken = fakeJwt(Math.floor(now.getTime() / 1000) + 29 * 86400);
  const freshDbToken = fakeJwt(Math.floor(now.getTime() / 1000) + 20 * 86400);
  const { store } = memoryStore({
    _id: "olsera-financial",
    accessTokenEnc: encryptSecret(freshDbToken, TEST_ENV),
    expiresAt: decodeJwtExpiry(freshDbToken),
    source: "oauth-refresh",
    renewedAt: now,
  });

  const active = await getActiveOlseraFinancialToken({
    allowAutoRenew: false,
    preferDb: true,
    env: { ...TEST_ENV, OLSERA_INTERNAL_TOKEN: revokedEnvToken },
    store,
    now,
  });
  assert.equal(active?.token, freshDbToken);
  assert.equal(active?.source, "oauth-refresh");
  assert.equal(active?.renewedAt?.toISOString(), now.toISOString());
});

test("sendOperationalAlert: meredaksi token bot Telegram dan rahasia OAuth", async () => {
  const bodies: string[] = [];
  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    bodies.push(String(init?.body ?? ""));
    return new Response("ok", { status: 200 });
  }) as typeof fetch;

  await sendOperationalAlert(
    {
      key: "test-redact",
      severity: "warning",
      title: "Cek Redaksi",
      message: "https://api.telegram.org/bot999999:AAA_BBB_CCC/sendMessage OLSERA_INTERNAL_OAUTH_CLIENT_SECRET=mysecret123",
    },
    {
      env: { ALERT_WEBHOOK_URL: "https://hooks.example.com/notify" },
      fetchImpl,
      skipCooldown: true,
    },
  );
  assert.equal(bodies.length, 1);
  assert.ok(!bodies[0].includes("AAA_BBB_CCC"));
  assert.ok(!bodies[0].includes("mysecret123"));
});
