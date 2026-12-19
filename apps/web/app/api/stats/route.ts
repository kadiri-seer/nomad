/**
 * Nomad's stats, for the team only: a team account signs a short message (lib/stats/shared.ts). Worked out at most
 * every 10 minutes. The Telegram bot's /stats gives the same to chats linked to a team account.
 */
import { getAddress, isAddress, verifyMessage, type Hex } from "viem";
import { json, rateLimited } from "@/lib/server/account-routes";
import { redisFromEnv } from "@/lib/redis";
import { REVIEWERS } from "@/lib/bounties/list";
import { mainAccountOf } from "@/lib/server/agent-exec";
import { teamStats } from "@/lib/server/team-stats";
import { statsMessage } from "@/lib/stats/shared";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function POST(req: Request) {
  if (await rateLimited(req, "stats", 10)) return json({ error: "Too many requests. Wait a minute." }, 429);
  const redis = redisFromEnv();
  if (!redis) return json({ error: "Storage is not set up." }, 503);
  let b: { signer?: string; at?: number; signature?: string };
  try {
    b = await req.json();
  } catch {
    return json({ error: "Not JSON." }, 400);
  }
  if (typeof b.signer !== "string" || !isAddress(b.signer, { strict: false })) return json({ error: "signer is not an address." }, 400);
  const at = Number(b.at);
  if (!Number.isFinite(at) || Math.abs(Date.now() - at) > 10 * 60_000) return json({ error: "The signature is too old. Try again." }, 400);
  const signer = getAddress(b.signer);
  if (!(typeof b.signature === "string" && (await verifyMessage({ address: signer, message: statsMessage(signer, at), signature: b.signature as Hex }).catch(() => false))))
    return json({ error: "The signature does not match." }, 403);
  const account = getAddress(await mainAccountOf(signer));
  if (!REVIEWERS.some((r) => [signer, account].some((a) => a.toLowerCase() === r.toLowerCase()))) return json({ error: "Only the Nomad team can see this." }, 403);
  return json(await teamStats(redis));
}
