/**
 * Polymarket orders for hosted agents, placed from Stockholm: Polymarket refuses orders from US servers, and Nomad's
 * runner runs in Washington. Only the runner can call this (its own signature on the body); each call acts for one
 * agent that trades on Polymarket, with its creator's session key, within that agent's amount per trade.
 */
import { getAddress, type Hex } from "viem";
import { json } from "@/lib/server/account-routes";
import { agentEnv } from "@/lib/server/agent-api";
import { actSignature, pmApi, pmBuilder, pmLinkKey, pmSessionKey, PM_MAX_TRADE_USD, type PmLink, type PmOp } from "@/lib/server/polymarket";

export const dynamic = "force-dynamic";
export const preferredRegion = "arn1";
export const maxDuration = 60;

export async function POST(req: Request) {
  const env = agentEnv();
  if (!env) return json({ error: "Not set up." }, 503);
  const body = await req.text();
  if (req.headers.get("x-nomad-act") !== actSignature(env.secret, body)) return json({ error: "Not allowed." }, 403);
  let b: { agentId?: string; at?: number } & Partial<PmOp>;
  try {
    b = JSON.parse(body);
  } catch {
    return json({ error: "Not JSON." }, 400);
  }
  if (!Number.isFinite(b.at) || Math.abs(Date.now() - Number(b.at)) > 120_000) return json({ error: "Too old." }, 400);
  const agent = typeof b.agentId === "string" ? await env.store.get(b.agentId) : null;
  if (!agent || agent.venue !== "polymarket") return json({ error: "No such Polymarket agent." }, 404);
  const link = await env.store.cacheGet<PmLink>(pmLinkKey(agent.signer));
  if (!link) return json({ error: "Its creator's Polymarket wallet is not connected." }, 409);
  const key = pmSessionKey(env.secret, agent.signer) as Hex;
  const wallet = getAddress(link.wallet);
  const api = await pmApi(pmBuilder()?.code);
  try {
    if (b.op === "cash") return json({ result: await api.cash(key, wallet) });
    const cap = Math.min(Number(agent.pmPerTradeUsd ?? 0), PM_MAX_TRADE_USD);
    if (b.op === "buy" && typeof b.assetId === "string" && Number(b.amountUsd) > 0 && Number(b.amountUsd) <= cap + 1e-9 && Number(b.maxPrice) > 0 && Number(b.maxPrice) < 1)
      return json({ result: await api.buy(key, wallet, b.assetId, Number(b.amountUsd), Number(b.maxPrice)) });
    if (b.op === "sell" && typeof b.assetId === "string" && Number(b.shares) > 0 && Number(b.minPrice) > 0 && Number(b.minPrice) < 1)
      return json({ result: await api.sell(key, wallet, b.assetId, Number(b.shares), Number(b.minPrice)) });
    return json({ error: "Not an allowed order." }, 400);
  } catch (e) {
    return json({ result: { ok: false, error: String((e as Error).message ?? e).replace(/https?:\/\/\S+/g, "").slice(0, 200) } });
  }
}
