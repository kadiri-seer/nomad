/**
 * A person's Robinhood (brokerage) link. GET, without signing: whether they connected it, and which of their agents
 * trades it or could. POST, signed by their sign-in wallet: start connecting (returns Robinhood's sign-in page),
 * disconnect (Nomad forgets the sign-in and stops the agent trading there), or view the Agentic account's value,
 * buying power and holdings, which only they see.
 */
import { getAddress, isAddress, keccak256, verifyMessage, type Hex } from "viem";
import { json, rateLimited } from "@/lib/server/account-routes";
import { viewerAccount } from "@/lib/server/viewer";
import { bindSignIn } from "@/lib/server/sign-in-guard";
import { agentEnv } from "@/lib/server/agent-api";
import { mainAccountOf } from "@/lib/server/agent-exec";
import { last4, robinhoodAccounts, RhNotLinked } from "@/lib/server/robinhood-account";
import { positionsIn } from "@/lib/server/robinhood-tools";
import { robinhoodMessage, type RhAction } from "@/lib/robinhood/shared";
import { WEBSITE } from "@/lib/site";

export const dynamic = "force-dynamic";

const on = () => process.env.AGENT_ROBINHOOD !== "off";

export async function GET(req: Request) {
  if (await rateLimited(req, "robinhood-status", 60)) return json({ error: "Too many requests. Wait a minute." }, 429);
  const env = agentEnv();
  if (!env || !on()) return json({ ready: false });
  // Which brokers someone connected, and their agents' limits there, are only for them.
  const owner = await viewerAccount(req);
  const rh = robinhoodAccounts({ redis: env.redis, secret: env.secret });
  const client = await rh.client(rh.redirectFor(process.env.NOMAD_SITE_URL?.trim() || WEBSITE));
  const open = { open: client.ok, ...(client.ok ? { clientId: client.clientId } : { closedWhy: client.error }) };
  if (!owner) return json({ ready: true, signedOut: true, ...open });
  const [status, agents] = await Promise.all([rh.status(owner), env.store.ofOwner(owner)]);
  const trading = agents.find((a) => a.rhAccount);
  return json({
    ready: true,
    // Whether Robinhood takes new connections from Nomad right now (its client id is public: it is in every sign-in link).
    ...open,
    linked: status.linked,
    agentic: status.agentic,
    broken: status.broken,
    trading: trading ? { id: trading.id, name: trading.name, perOrderUsd: trading.rhAccount!.perOrderUsd, ordersPerDay: trading.rhAccount!.ordersPerDay } : null,
    eligible: agents.filter((a) => a.template === "blank").map((a) => ({ id: a.id, name: a.name }))
  });
}

/** A number from Robinhood's answer under any of these names, wherever it sits. */
function numberIn(v: unknown, names: string[], depth = 0): number | null {
  if (depth > 5 || !v || typeof v !== "object") return null;
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    if (names.includes(k)) {
      const n = Number(typeof x === "object" && x ? ((x as Record<string, unknown>).amount ?? (x as Record<string, unknown>).value) : x);
      if (Number.isFinite(n)) return n;
    }
  }
  for (const x of Object.values(v as Record<string, unknown>)) {
    const n = numberIn(x, names, depth + 1);
    if (n !== null) return n;
  }
  return null;
}

export async function POST(req: Request) {
  if (await rateLimited(req, "robinhood", 20)) return json({ error: "Too many tries. Wait a minute." }, 429);
  const env = agentEnv();
  if (!env || !on()) return json({ error: "Robinhood isn't switched on here yet." }, 503);
  let b: { signer?: string; at?: number; signature?: string; action?: string };
  try {
    b = await req.json();
  } catch {
    return json({ error: "Not JSON." }, 400);
  }
  if (b.action !== "connect" && b.action !== "disconnect" && b.action !== "view") return json({ error: "Unknown request." }, 400);
  const action: RhAction = b.action;
  if (typeof b.signer !== "string" || !isAddress(b.signer, { strict: false })) return json({ error: "signer is not an address." }, 400);
  const at = Number(b.at);
  if (!Number.isFinite(at) || Math.abs(Date.now() - at) > 10 * 60_000) return json({ error: "The signature is too old. Try again." }, 400);
  const signer = getAddress(b.signer);
  const ok = typeof b.signature === "string" && (await verifyMessage({ address: signer, message: robinhoodMessage(signer, action, at), signature: b.signature as Hex }).catch(() => false));
  if (!ok) return json({ error: "The signature does not match." }, 403);
  if (!(await env.store.lock(`owner-sig:${keccak256(b.signature as Hex)}`, 15 * 60))) return json({ error: "That signature was used already. Try again." }, 409);
  const account = getAddress(await mainAccountOf(signer));
  const rh = robinhoodAccounts({ redis: env.redis, secret: env.secret });

  if (action === "connect") {
    try {
      const url = await rh.start(account, rh.redirectFor(process.env.NOMAD_SITE_URL?.trim() || WEBSITE));
      return bindSignIn(json({ url }), "robinhood", url);
    } catch (e) {
      return json({ error: (e as Error).message }, 502);
    }
  }
  if (action === "disconnect") {
    await rh.unlink(account);
    for (const a of await env.store.ofOwner(account)) {
      if (!a.rhAccount) continue;
      delete a.rhAccount;
      await env.store.save(a);
      await env.store.addMove(a.id, { at: Date.now(), text: "Its creator disconnected Robinhood, so it no longer trades there. Anything it bought stays in the Agentic account." });
    }
    return json({ linked: false });
  }
  try {
    const s = await rh.session(account);
    if (!s.accountNumber) return json({ linked: true, agentic: false });
    const [portfolio, positions] = await Promise.all([s.call("get_portfolio", { account_number: s.accountNumber }), s.call("get_equity_positions", { account_number: s.accountNumber }).catch(() => "")]);
    let p: unknown = null;
    try {
      p = JSON.parse(portfolio);
    } catch {
      /* not JSON */
    }
    return json({
      linked: true,
      agentic: true,
      last4: last4(s.accountNumber),
      value: numberIn(p, ["total_value", "total_market_value", "portfolio_value", "equity", "total_equity", "market_value"]),
      buyingPower: numberIn(p, ["buying_power", "available_buying_power", "cash_available_for_trading", "buying_power_amount"]),
      positions: positionsIn(positions).slice(0, 30)
    });
  } catch (e) {
    if (e instanceof RhNotLinked) return json({ error: e.message, linked: false }, 409);
    return json({ error: `Robinhood did not answer: ${(e as Error).message.slice(0, 160)}` }, 502);
  }
}
