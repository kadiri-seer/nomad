/**
 * A person's Coinbase link. GET, without signing: whether they connected a key, and which of their agents trades it
 * or could. POST, signed by their sign-in wallet: connect a trade-only key (checked with Coinbase, kept encrypted,
 * never shown again), disconnect (Nomad forgets the key and stops the agent trading there), or view the portfolio's
 * balances and latest fills, which only they see.
 */
import { getAddress, isAddress, keccak256, verifyMessage, type Hex } from "viem";
import { json, rateLimited } from "@/lib/server/account-routes";
import { viewerAccount } from "@/lib/server/viewer";
import { agentEnv } from "@/lib/server/agent-api";
import { mainAccountOf } from "@/lib/server/agent-exec";
import { parseKey } from "@/lib/server/coinbase";
import { stockHoldings } from "@/lib/server/coinbase-tools";
import { CbNotLinked, coinbaseAccounts } from "@/lib/server/coinbase-account";
import { coinbaseKeyHash, coinbaseMessage, type CbAction } from "@/lib/coinbase/shared";

export const dynamic = "force-dynamic";

const on = () => process.env.AGENT_COINBASE !== "off";

export async function GET(req: Request) {
  if (await rateLimited(req, "coinbase-status", 60)) return json({ error: "Too many requests. Wait a minute." }, 429);
  const env = agentEnv();
  if (!env || !on()) return json({ ready: false });
  // Which brokers someone connected, and their agents' limits there, are only for them.
  const owner = await viewerAccount(req);
  if (!owner) return json({ ready: true, signedOut: true });
  const [status, agents] = await Promise.all([coinbaseAccounts({ redis: env.redis, secret: env.secret }).status(owner), env.store.ofOwner(owner)]);
  const trading = agents.find((a) => a.cbAccount);
  return json({
    ready: true,
    linked: status.linked,
    broken: status.broken,
    portfolioType: status.portfolioType,
    trading: trading ? { id: trading.id, name: trading.name, ...trading.cbAccount! } : null,
    eligible: agents.filter((a) => a.template === "blank").map((a) => ({ id: a.id, name: a.name }))
  });
}

export async function POST(req: Request) {
  if (await rateLimited(req, "coinbase", 20)) return json({ error: "Too many tries. Wait a minute." }, 429);
  const env = agentEnv();
  if (!env || !on()) return json({ error: "Coinbase isn't switched on here yet." }, 503);
  let b: { signer?: string; at?: number; signature?: string; action?: string; file?: unknown; name?: unknown; privateKey?: unknown };
  try {
    b = await req.json();
  } catch {
    return json({ error: "Not JSON." }, 400);
  }
  if (b.action !== "connect" && b.action !== "disconnect" && b.action !== "view") return json({ error: "Unknown request." }, 400);
  const action: CbAction = b.action;
  if (typeof b.signer !== "string" || !isAddress(b.signer, { strict: false })) return json({ error: "signer is not an address." }, 400);
  const at = Number(b.at);
  if (!Number.isFinite(at) || Math.abs(Date.now() - at) > 10 * 60_000) return json({ error: "The signature is too old. Try again." }, 400);
  let key = null;
  if (action === "connect") {
    try {
      key = parseKey({ file: b.file, name: b.name, privateKey: b.privateKey });
    } catch (e) {
      return json({ error: (e as Error).message }, 400);
    }
  }
  const signer = getAddress(b.signer);
  const message = coinbaseMessage(signer, action, at, key ? await coinbaseKeyHash({ file: b.file, name: b.name, privateKey: b.privateKey }) : "");
  const ok = typeof b.signature === "string" && (await verifyMessage({ address: signer, message, signature: b.signature as Hex }).catch(() => false));
  if (!ok) return json({ error: "The signature does not match." }, 403);
  if (!(await env.store.lock(`owner-sig:${keccak256(b.signature as Hex)}`, 15 * 60))) return json({ error: "That signature was used already. Try again." }, 409);
  const account = getAddress(await mainAccountOf(signer));
  const cb = coinbaseAccounts({ redis: env.redis, secret: env.secret });

  if (action === "connect") {
    try {
      return json(await cb.connect(account, key!));
    } catch (e) {
      return json({ error: (e as Error).message }, 400);
    }
  }
  if (action === "disconnect") {
    await cb.unlink(account);
    for (const a of await env.store.ofOwner(account)) {
      if (!a.cbAccount) continue;
      delete a.cbAccount;
      await env.store.save(a);
      await env.store.addMove(a.id, { at: Date.now(), text: "Its creator disconnected Coinbase, so it no longer trades there. Anything it bought stays in the portfolio." });
    }
    return json({ linked: false });
  }
  try {
    const api = await cb.api(account);
    const [acc, fills] = await Promise.all([
      api.get("/api/v3/brokerage/accounts", { limit: 250 }) as Promise<{ accounts?: { currency?: string; available_balance?: { value?: string }; hold?: { value?: string } }[] }>,
      (api.get("/api/v3/brokerage/orders/historical/fills", { limit: 10 }) as Promise<{ fills?: { product_id?: string; side?: string; size?: string; price?: string; trade_time?: string }[] }>).catch(() => ({ fills: [] }))
    ]);
    const balances = (acc.accounts ?? [])
      .map((a) => ({ currency: String(a.currency ?? "").toUpperCase(), amount: Number(a.available_balance?.value ?? 0) + Number(a.hold?.value ?? 0) }))
      .filter((a) => a.currency && a.amount > 0)
      .slice(0, 30);
    const stocks = await stockHoldings(api).catch(() => []);
    for (const h of stocks) balances.push({ currency: h.symbol, amount: h.shares });
    return json({ linked: true, balances, fills: (fills.fills ?? []).map((f) => ({ product: f.product_id, side: f.side, size: f.size, price: f.price, at: f.trade_time })) });
  } catch (e) {
    if (e instanceof CbNotLinked) return json({ error: e.message, linked: false }, 409);
    return json({ error: `Coinbase did not answer: ${(e as Error).message.slice(0, 160)}` }, 502);
  }
}
