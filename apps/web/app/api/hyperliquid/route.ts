/**
 * A person's Hyperliquid link, read without signing: their Hyperliquid account (their sign-in wallet's address), the
 * trade-only key Nomad keeps for it, whether they approved that key and Nomad's builder fee, what the account holds,
 * which of their agents can and does trade there. The approvals themselves are signed in their browser and sent straight to
 * Hyperliquid; nothing here can move their money.
 */
import { getAddress, isAddress } from "viem";
import { json, rateLimited } from "@/lib/server/account-routes";
import { agentEnv } from "@/lib/server/agent-api";
import { builderActive, HL_AGENT_NAME, HL_BUILDER_MIN_USD, hlAccountUrl, hlApi, hlLinkStatus } from "@/lib/server/hyperliquid";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  if (await rateLimited(req, "hyperliquid", 60)) return json({ error: "Too many requests. Wait a minute." }, 429);
  const q = new URL(req.url).searchParams;
  const user = q.get("user") ?? "";
  const owner = q.get("owner") ?? "";
  if (!isAddress(user, { strict: false }) || !isAddress(owner, { strict: false })) return json({ error: "user and owner must be addresses." }, 400);
  const env = agentEnv();
  if (!env || process.env.AGENT_HYPERLIQUID === "off") return json({ ready: false });
  const u = getAddress(user);
  try {
    const api = await hlApi();
    const [link, active, agents] = await Promise.all([
      hlLinkStatus(api, env.secret, u),
      builderActive(api, {
        get: async () => (await env.store.cacheGet<boolean>("hl-builder-active")) ?? null,
        set: (v) => env.store.cacheSet("hl-builder-active", v, 600)
      }),
      env.store.ofOwner(getAddress(owner))
    ]);
    const trading = agents.find((a) => a.venue === "hyperliquid" && a.signer.toLowerCase() === u.toLowerCase());
    return json({
      ready: true,
      ...link,
      agentName: HL_AGENT_NAME,
      builderActive: active,
      builderMinUsd: HL_BUILDER_MIN_USD,
      explorer: hlAccountUrl(u),
      trading: trading ? { id: trading.id, name: trading.name, perTradeUsd: trading.hlPerTradeUsd ?? null } : null,
      eligible: agents.filter((a) => a.signer.toLowerCase() === u.toLowerCase() && (a.template === "trader" || a.template === "blank")).map((a) => ({ id: a.id, name: a.name }))
    });
  } catch {
    return json({ ready: true, error: "Hyperliquid did not answer. Try again in a minute." }, 502);
  }
}
