/**
 * Binance account calls for hosted agents, made from Stockholm: Binance refuses US servers, and Nomad's runner runs in
 * Washington. Only the runner can call this (its own signature on the body). Each call acts for one agent that trades
 * its creator's Binance Agentic sub-account, within that agent's limit per order.
 */
import { json } from "@/lib/server/account-routes";
import { agentEnv } from "@/lib/server/agent-api";
import { binanceAccounts, BnNotLinked } from "@/lib/server/binance-account";
import { bnActSignature, runBinanceOp, type BnOp } from "@/lib/server/binance";
import { BN_MAX_ORDER_USD, BN_MIN_ORDER_USD } from "@/lib/binance/shared";

export const dynamic = "force-dynamic";
export const preferredRegion = "arn1";
export const maxDuration = 60;

const SYMBOL = /^[A-Z0-9]{2,20}$/;
const CLIENT = /^nomad-[\w-]{6,30}$/;

export async function POST(req: Request) {
  const env = agentEnv();
  if (!env) return json({ error: "Not set up." }, 503);
  const body = await req.text();
  if (req.headers.get("x-nomad-act") !== bnActSignature(env.secret, body)) return json({ error: "Not allowed." }, 403);
  let b: { agentId?: string; at?: number } & Partial<{ op: string; symbol: string; quoteUsd: string; quantity: string; clientId: string }>;
  try {
    b = JSON.parse(body);
  } catch {
    return json({ error: "Not JSON." }, 400);
  }
  if (!Number.isFinite(b.at) || Math.abs(Date.now() - Number(b.at)) > 120_000) return json({ error: "Too old." }, 400);
  // Each signed call works once: a copy sent again within its two minutes is refused.
  if (!(await env.store.lock(`bn-act:${req.headers.get("x-nomad-act")}`, 180))) return json({ error: "Already used." }, 409);
  const agent = typeof b.agentId === "string" ? await env.store.get(b.agentId) : null;
  if (!agent?.bnAccount) return json({ error: "No such agent trading Binance." }, 404);
  let op: BnOp | null = null;
  if (b.op === "account") op = { op: "account" };
  else if (b.op === "trades" && SYMBOL.test(String(b.symbol))) op = { op: "trades", symbol: String(b.symbol) };
  else if (b.op === "buy" && SYMBOL.test(String(b.symbol)) && CLIENT.test(String(b.clientId))) {
    const usd = Number(b.quoteUsd);
    const cap = Math.min(Number(agent.bnAccount.perOrderUsd), BN_MAX_ORDER_USD);
    if (/^\d{1,3}(\.\d{1,2})?$/.test(String(b.quoteUsd)) && usd >= BN_MIN_ORDER_USD && usd <= cap + 1e-9) op = { op: "buy", symbol: String(b.symbol), quoteUsd: String(b.quoteUsd), clientId: String(b.clientId) };
  } else if (b.op === "sell" && SYMBOL.test(String(b.symbol)) && CLIENT.test(String(b.clientId)) && /^\d{1,12}(\.\d{1,12})?$/.test(String(b.quantity)) && Number(b.quantity) > 0)
    op = { op: "sell", symbol: String(b.symbol), quantity: String(b.quantity), clientId: String(b.clientId) };
  if (!op) return json({ error: "Not an allowed call." }, 400);
  try {
    const s = await binanceAccounts({ redis: env.redis, secret: env.secret }).session(agent.owner);
    return json({ result: await runBinanceOp(s, op) });
  } catch (e) {
    if (e instanceof BnNotLinked) return json({ error: e.message, ended: true }, 409);
    return json({ error: String((e as Error).message ?? e).replace(/https?:\/\/\S+/g, "").slice(0, 240) }, 502);
  }
}
