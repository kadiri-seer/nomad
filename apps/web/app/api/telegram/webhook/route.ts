/** Telegram sends every message to the bot here. Only Telegram knows the secret header, which comes from the bot's token. */
import { timingSafeEqual } from "node:crypto";
import { json } from "@/lib/server/account-routes";
import { bountyEnv } from "@/lib/server/bounty-env";
import { redisFromEnv } from "@/lib/redis";
import { handleUpdate, telegramApi, webhookSecret, type BountyLine, type Update } from "@/lib/server/telegram";
import { botDeps, telegramToken } from "@/lib/server/telegram-env";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export async function POST(req: Request) {
  const token = telegramToken();
  const redis = redisFromEnv();
  if (!token || !redis) return json({ error: "Not set up." }, 404);
  if (!same(req.headers.get("x-telegram-bot-api-secret-token") ?? "", webhookSecret(token))) return json({ error: "Not allowed." }, 401);
  const update = (await req.json().catch(() => null)) as Update | null;
  if (!update) return json({ ok: true });
  const api = telegramApi(token);
  const bounties = async () => ((await bountyEnv()?.publicList()) ?? []) as unknown as BountyLine[];
  try {
    await handleUpdate(await botDeps(redis, api, bounties), update);
  } catch {
    /* Telegram would send it again; one failed reply is better than a loop */
  }
  return json({ ok: true });
}
