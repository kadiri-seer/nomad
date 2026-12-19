/** Nomad's stats as the team reads them: on-chain users brought up to date first, then cached for 10 minutes. */
import type { RedisLike } from "../redis";
import { agentStore } from "./agents-store";
import { nomadStats, type NomadStats } from "./stats";
import { countSponsoredAccounts } from "./sponsored-accounts";

export async function teamStats(redis: RedisLike): Promise<NomadStats & { onChainCount: { done: boolean; error?: string } }> {
  const store = agentStore(redis);
  const hit = await store.cacheGet<NomadStats & { onChainCount: { done: boolean; error?: string } }>("nomad-team-stats");
  if (hit) return hit;
  const onChainCount = await countSponsoredAccounts(redis, { budgetMs: 25_000 }).catch((e: Error) => ({ done: false, error: e.message.slice(0, 80) }));
  const stats = { ...(await nomadStats(redis, Date.now())), onChainCount };
  await store.cacheSet("nomad-team-stats", stats, onChainCount.done ? 600 : 60);
  return stats;
}
