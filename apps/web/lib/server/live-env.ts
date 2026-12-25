/** What Nomad Live's routes need: the agent store, Redis and every agent (for the one-time totals backfill). */
import { agentEnv } from "./agent-api";
import { allAgentRecords } from "./stats";
import type { LiveDeps } from "./live";

export function liveDeps(): LiveDeps | null {
  const env = agentEnv();
  if (!env) return null;
  return { store: env.store, redis: env.redis, allAgents: () => allAgentRecords(env.redis) };
}
