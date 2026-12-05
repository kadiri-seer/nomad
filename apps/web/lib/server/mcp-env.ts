/** What /mcp and the OAuth routes need on the server: Redis, the agent store, values, and the bounty list. */
import type { Address } from "viem";
import { redisFromEnv } from "../redis";
import { agentEnv } from "./agent-api";
import { serverClient } from "./agent-exec";
import { portfolio } from "./agent-portfolio";
import { hlApi } from "./hyperliquid";
import type { McpDeps } from "./nomad-mcp";
import { stoa } from "./stoa";

export function oauthRedis() {
  return redisFromEnv();
}

export function mcpDeps(): McpDeps | null {
  const env = agentEnv();
  const redis = redisFromEnv();
  if (!env || !redis) return null;
  const s = stoa();
  const prices = async (tokens: Address[]) => {
    const out = new Map<string, number | null>();
    for (let i = 0; i < tokens.length; i += 5) {
      const ctx = await s.marketContext(tokens.slice(i, i + 5));
      for (const t of ctx.tokens) out.set(t.address.toLowerCase(), t.priceUsd);
    }
    return out;
  };
  return {
    store: env.store,
    redis,
    portfolio: (a) =>
      portfolio(
        { client: serverClient(), cache: env.store, positions: (id) => env.store.positions(id), prices, hl: process.env.AGENT_HYPERLIQUID === "off" ? null : async (u) => (await hlApi()).state(u), now: Date.now() },
        a
      ),
    bounties: async () => {
      const { bountyEnv } = await import("./bounty-env");
      return ((await bountyEnv()?.publicList()) ?? []) as unknown as Awaited<ReturnType<McpDeps["bounties"]>>;
    },
    now: () => Date.now()
  };
}
