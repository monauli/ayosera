// Server-side proactive alert notifier (Telegram & Webhook) with MongoDB cooldown deduplication.

export type OperationalAlertSeverity = "info" | "warning" | "critical";

export type OperationalAlert = {
  /** Kunci unik untuk deduplikasi cooldown, mis. "olsera-token-expiring", "cron-failed:olsera-sales". */
  key: string;
  severity: OperationalAlertSeverity;
  title: string;
  message: string;
  /** Jeda minimum antar kirim alert dengan key yang sama (default 6 jam). */
  cooldownMs?: number;
};

export type AlertSendOutcome = {
  sent: boolean;
  skippedReason?: "not-configured" | "cooldown" | "delivery-failed";
  channels: string[];
};

const DEFAULT_COOLDOWN_MS = 6 * 60 * 60 * 1000;
const ALERT_TIMEOUT_MS = 8_000;

function sanitizeAlertText(text: string): string {
  return text
    .replace(/mongodb(?:\+srv)?:\/\/[^\s]+/gi, "mongodb://[redacted]")
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [redacted]")
    .replace(/bot\d+:[A-Za-z0-9_-]+/g, "bot[redacted]")
    .replace(
      /(AYO_MOBILE_TOKEN|AYO_PRIVATE_KEY|CRON_SECRET|BETTER_AUTH_SECRET|OLSERA_SECRET_KEY|OLSERA_INTERNAL_TOKEN|OLSERA_INTERNAL_PASSWORD|OLSERA_INTERNAL_REFRESH_TOKEN|OLSERA_INTERNAL_OAUTH_CLIENT_SECRET|TELEGRAM_BOT_TOKEN|ALERT_WEBHOOK_SECRET)\s*[=:]\s*[^\s&]+/gi,
      "$1=[redacted]",
    )
    .slice(0, 2000);
}

export function isAlertChannelConfigured(env: Record<string, string | undefined> = process.env): boolean {
  const hasTelegram = Boolean(env.TELEGRAM_BOT_TOKEN?.trim() && env.TELEGRAM_CHAT_ID?.trim());
  const hasWebhook = Boolean(env.ALERT_WEBHOOK_URL?.trim());
  return hasTelegram || hasWebhook;
}

async function shouldThrottleAlert(key: string, cooldownMs: number, now: Date): Promise<boolean> {
  try {
    const { getDb, withMongo } = await import("./mongodb");
    return await withMongo(async () => {
      const col = (await getDb()).collection<{ _id: string; lastSentAt: Date }>("operational_alert_state");
      const doc = await col.findOne({ _id: key });
      if (doc?.lastSentAt && now.getTime() - doc.lastSentAt.getTime() < cooldownMs) {
        return true;
      }
      await col.updateOne(
        { _id: key },
        { $set: { lastSentAt: now, updatedAt: now } },
        { upsert: true },
      );
      return false;
    });
  } catch {
    // Jika MongoDB tidak bisa diakses saat alert kritis, tetap kirim alert.
    return false;
  }
}

export async function sendOperationalAlert(
  alert: OperationalAlert,
  options: {
    env?: Record<string, string | undefined>;
    fetchImpl?: typeof fetch;
    skipCooldown?: boolean;
    now?: Date;
  } = {},
): Promise<AlertSendOutcome> {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? new Date();

  if (!isAlertChannelConfigured(env)) {
    return { sent: false, skippedReason: "not-configured", channels: [] };
  }

  const cooldownMs = alert.cooldownMs ?? DEFAULT_COOLDOWN_MS;
  if (!options.skipCooldown && cooldownMs > 0) {
    const throttled = await shouldThrottleAlert(alert.key, cooldownMs, now);
    if (throttled) {
      return { sent: false, skippedReason: "cooldown", channels: [] };
    }
  }

  const severityTag = alert.severity === "critical" ? "[DARURAT]" : alert.severity === "warning" ? "[PERINGATAN]" : "[INFO]";
  const safeTitle = sanitizeAlertText(alert.title);
  const safeMessage = sanitizeAlertText(alert.message);
  const formatted = `${severityTag} AYOSERA — ${safeTitle}\n${safeMessage}`;
  const channels: string[] = [];

  const tgToken = env.TELEGRAM_BOT_TOKEN?.trim();
  const tgChat = env.TELEGRAM_CHAT_ID?.trim();
  if (tgToken && tgChat) {
    try {
      const res = await fetchImpl(`https://api.telegram.org/bot${tgToken}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: tgChat, text: formatted }),
        signal: AbortSignal.timeout(ALERT_TIMEOUT_MS),
      });
      if (res.ok) channels.push("telegram");
    } catch (error) {
      console.error("[alert-notifier] gagal kirim Telegram", sanitizeAlertText(error instanceof Error ? error.message : String(error)));
    }
  }

  const webhookUrl = env.ALERT_WEBHOOK_URL?.trim();
  if (webhookUrl) {
    try {
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      const webhookSecret = env.ALERT_WEBHOOK_SECRET?.trim();
      if (webhookSecret) headers.Authorization = `Bearer ${webhookSecret}`;
      const res = await fetchImpl(webhookUrl, {
        method: "POST",
        headers,
        body: JSON.stringify({
          source: "ayosera",
          key: alert.key,
          severity: alert.severity,
          title: safeTitle,
          message: safeMessage,
          text: formatted,
          timestamp: now.toISOString(),
        }),
        signal: AbortSignal.timeout(ALERT_TIMEOUT_MS),
      });
      if (res.ok) channels.push("webhook");
    } catch (error) {
      console.error("[alert-notifier] gagal kirim webhook", sanitizeAlertText(error instanceof Error ? error.message : String(error)));
    }
  }

  return channels.length > 0
    ? { sent: true, channels }
    : { sent: false, skippedReason: "delivery-failed", channels: [] };
}

/** Fire-and-forget safe wrapper: kegagalan kirim alert tidak pernah memutus proses utama. */
export function notifyOperationalAlertSafe(alert: OperationalAlert): void {
  void sendOperationalAlert(alert).catch((error) => {
    console.error("[alert-notifier] unexpected failure", error instanceof Error ? error.message : error);
  });
}
