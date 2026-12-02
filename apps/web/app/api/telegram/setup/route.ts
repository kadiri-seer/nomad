/**
 * Points the bot at this site (only ever this site's own webhook address) and reports whether Telegram can reach it.
 * Safe for anyone to call: it changes nothing but that, and says nothing secret.
 */
import { json, rateLimited } from "@/lib/server/account-routes";
import { redisFromEnv } from "@/lib/redis";
import { telegramApi } from "@/lib/server/telegram";
import { botUsername, ensureWebhook, telegramToken, WEBHOOK_URL } from "@/lib/server/telegram-env";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  if (await rateLimited(req, "telegram-setup", 6)) return json({ error: "Too many tries. Wait a minute." }, 429);
  const token = telegramToken();
  const redis = redisFromEnv();
  if (!token) return json({ ok: false, problem: "NOMAD_TELEGRAM_BOT_TOKEN is not set on this deployment." });
  if (!redis) return json({ ok: false, problem: "Storage is not connected." });
  const api = telegramApi(token);
  try {
    await redis.cmd(["DEL", "nomad:tg:hook"]);
    await ensureWebhook(redis, api, token);
    const info = await api.call<{ url?: string; pending_update_count?: number; last_error_message?: string; last_error_date?: number }>("getWebhookInfo");
    return json({ ok: info.url === WEBHOOK_URL, bot: await botUsername(redis, api), webhook: info.url, pending: info.pending_update_count ?? 0, lastError: info.last_error_message ?? null });
  } catch (e) {
    return json({ ok: false, problem: (e as Error).message });
  }
}
