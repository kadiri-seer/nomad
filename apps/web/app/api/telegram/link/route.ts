/**
 * Links a Nomad account to Telegram, or unlinks it. Signed by the account's sign-in wallet. Linking returns a t.me link
 * holding a one-use code that works for a few minutes; opening it in Telegram finishes the link.
 */
import { getAddress, isAddress, verifyMessage, type Hex } from "viem";
import { json, rateLimited } from "@/lib/server/account-routes";
import { mainAccountOf } from "@/lib/server/agent-exec";
import { redisFromEnv } from "@/lib/redis";
import { chatOf, LINK_MINUTES, newLinkCode, telegramApi, unlinkAccount } from "@/lib/server/telegram";
import { botUsername, ensureWebhook, telegramToken } from "@/lib/server/telegram-env";
import { telegramMessage, type TelegramAction } from "@/lib/telegram/shared";

export const dynamic = "force-dynamic";

/** Whether an account has linked Telegram alerts, and the bot's name. Says nothing about which chat. */
export async function GET(req: Request) {
  if (await rateLimited(req, "telegram-status", 60)) return json({ error: "Too many requests. Wait a minute." }, 429);
  const token = telegramToken();
  const redis = redisFromEnv();
  if (!token || !redis) return json({ linked: false, ready: false });
  const account = new URL(req.url).searchParams.get("account") ?? "";
  if (!isAddress(account, { strict: false })) return json({ error: "account is not an address." }, 400);
  const [chat, bot] = await Promise.all([chatOf(redis, getAddress(account)), botUsername(redis, telegramApi(token)).catch(() => null)]);
  return json({ linked: !!chat, ready: true, bot });
}

export async function POST(req: Request) {
  if (await rateLimited(req, "telegram-link", 20)) return json({ error: "Too many tries. Wait a minute." }, 429);
  const token = telegramToken();
  const redis = redisFromEnv();
  if (!token || !redis) return json({ error: "Telegram alerts aren't set up yet." }, 503);
  let b: { signer?: string; at?: number; signature?: string; action?: string };
  try {
    b = await req.json();
  } catch {
    return json({ error: "Not JSON." }, 400);
  }
  if (b.action !== "link" && b.action !== "unlink") return json({ error: "action must be link or unlink." }, 400);
  const action: TelegramAction = b.action;
  if (typeof b.signer !== "string" || !isAddress(b.signer, { strict: false })) return json({ error: "signer is not an address." }, 400);
  const at = Number(b.at);
  if (!Number.isFinite(at) || Math.abs(Date.now() - at) > 10 * 60_000) return json({ error: "The signature is too old. Try again." }, 400);
  const signer = getAddress(b.signer);
  const ok = typeof b.signature === "string" && (await verifyMessage({ address: signer, message: telegramMessage(signer, action, at), signature: b.signature as Hex }).catch(() => false));
  if (!ok) return json({ error: "The signature does not match." }, 403);
  const account = getAddress(await mainAccountOf(signer));
  if (action === "unlink") {
    await unlinkAccount(redis, account);
    return json({ linked: false });
  }
  const api = telegramApi(token);
  try {
    await ensureWebhook(redis, api, token);
    const [username, code, linked] = await Promise.all([botUsername(redis, api), newLinkCode(redis, account), chatOf(redis, account)]);
    return json({ url: `https://t.me/${username}?start=${code}`, linked: !!linked, minutes: LINK_MINUTES });
  } catch {
    return json({ error: "Telegram didn't answer. Try again in a minute." }, 502);
  }
}
