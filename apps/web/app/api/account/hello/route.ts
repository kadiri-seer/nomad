/**
 * The account page says hello once a visit when someone is signed in, so Nomad can count the people who use it
 * (lib/server/stats.ts recordSignIn). Only their Privy user id and account address are kept, and only the first time.
 */
import { getAddress, isAddress } from "viem";
import { json, rateLimited } from "@/lib/server/account-routes";
import { redisFromEnv } from "@/lib/redis";
import { privyUser } from "@/lib/server/privy-auth";
import { recordSignIn } from "@/lib/server/stats";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  if (await rateLimited(req, "hello", 10)) return json({ ok: false }, 429);
  const redis = redisFromEnv();
  if (!redis) return json({ ok: false }, 503);
  const user = await privyUser((req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "")).catch(() => null);
  if (!user) return json({ ok: false }, 401);
  const b = (await req.json().catch(() => ({}))) as { account?: string };
  const account = typeof b.account === "string" && isAddress(b.account, { strict: false }) ? getAddress(b.account) : "";
  await recordSignIn(redis, user, account, Date.now());
  return json({ ok: true });
}
