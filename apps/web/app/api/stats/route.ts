/** Nomad's numbers: totals only, worked out at most every 10 minutes (lib/server/stats.ts). */
import { json, rateLimited } from "@/lib/server/account-routes";
import { redisFromEnv } from "@/lib/redis";
import { agentStore } from "@/lib/server/agents-store";
import { nomadStats, type NomadStats } from "@/lib/server/stats";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(req: Request) {
  if (await rateLimited(req, "stats", 20)) return json({ error: "Too many requests. Wait a minute." }, 429);
  const redis = redisFromEnv();
  if (!redis) return json({ error: "Storage is not set up." }, 503);
  const store = agentStore(redis);
  const hit = await store.cacheGet<NomadStats>("nomad-stats");
  if (hit) return json(hit);
  const stats = await nomadStats(redis, Date.now());
  await store.cacheSet("nomad-stats", stats, 600);
  return json(stats);
}
