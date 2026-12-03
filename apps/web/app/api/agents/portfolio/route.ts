/**
 * What each of a person's agents is worth, for its creator alone (signed by their Google wallet, like their moves):
 * USDG, tokens at Stoa's price now against what they cost, and up or down against what they put in.
 */
import { getAddress, isAddress, verifyMessage, type Address, type Hex } from "viem";
import { json, rateLimited } from "@/lib/server/account-routes";
import { agentEnv } from "@/lib/server/agent-api";
import { mainAccountOf, serverClient } from "@/lib/server/agent-exec";
import { portfolio } from "@/lib/server/agent-portfolio";
import { hlApi } from "@/lib/server/hyperliquid";
import { stoa } from "@/lib/server/stoa";
import { viewMessage } from "@/lib/agents/shared";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function POST(req: Request) {
  if (await rateLimited(req, "agents-portfolio", 30)) return json({ error: "Too many requests. Wait a minute." }, 429);
  let b: { signer?: string; at?: number; signature?: string; id?: string };
  try {
    b = await req.json();
  } catch {
    return json({ error: "Not JSON." }, 400);
  }
  if (typeof b.signer !== "string" || !isAddress(b.signer, { strict: false })) return json({ error: "signer is not an address." }, 400);
  const at = Number(b.at);
  if (!Number.isFinite(at) || Math.abs(Date.now() - at) > 10 * 60_000) return json({ error: "The signature is too old. Try again." }, 400);
  const signer = getAddress(b.signer);
  const ok = typeof b.signature === "string" && (await verifyMessage({ address: signer, message: viewMessage(signer, at), signature: b.signature as Hex }).catch(() => false));
  if (!ok) return json({ error: "The signature does not match." }, 403);
  const env = agentEnv();
  if (!env) return json({ portfolios: [] });
  const agents = (await env.store.ofOwner(getAddress(await mainAccountOf(signer)))).filter((a) => !b.id || a.id === b.id);
  const s = stoa();
  const prices = async (tokens: Address[]) => {
    const out = new Map<string, number | null>();
    for (let i = 0; i < tokens.length; i += 5) {
      const ctx = await s.marketContext(tokens.slice(i, i + 5));
      for (const t of ctx.tokens) out.set(t.address.toLowerCase(), t.priceUsd);
    }
    return out;
  };
  const deps = {
    client: serverClient(),
    cache: env.store,
    positions: (id: string) => env.store.positions(id),
    prices,
    hl: process.env.AGENT_HYPERLIQUID === "off" ? null : async (u: Address) => (await hlApi()).state(u),
    now: Date.now()
  };
  const portfolios = await Promise.all(agents.map((a) => portfolio(deps, a).catch(() => null)));
  return json({ portfolios: portfolios.filter((p) => p !== null) });
}
