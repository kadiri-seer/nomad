/** Pons with this deployment's store: what a landed launch records (the agent's move, Nomad's totals). */
import type { RedisLike } from "../redis";
import type { Hex } from "viem";
import type { AgentStore } from "./agents-store";
import { ponsAccounts } from "./pons";

export const ponsOn = () => process.env.AGENT_PONS !== "off";

export function ponsFor(env: { redis: RedisLike; secret: Hex; store: AgentStore }) {
  return ponsAccounts({
    redis: env.redis,
    secret: env.secret,
    onLanded: async (p) => {
      await env.store.addMove(p.agentId, {
        at: Date.now(),
        text: `Launched ${p.name} ($${p.symbol}) on Pons, paired with USDG, after its creator approved it (creator tax ${(p.taxBps ?? 0) / 100}%, buyback ${p.buyback ? "on" : "off"}). Pons paid the gas and the launch fee.`,
        ...(p.tx ? { tx: p.tx } : {})
      });
      await env.store.tally({ "pons:launches": 1 });
    }
  });
}
