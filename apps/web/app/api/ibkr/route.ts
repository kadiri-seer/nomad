/**
 * A person's Interactive Brokers link. GET, without signing: whether they connected, whether the sign-in has ended,
 * and which of their agents works there or could. POST, signed by their sign-in wallet: connect (returns IBKR's sign-in
 * page), disconnect (Nomad forgets the sign-in, asks IBKR to end it, and stops the agent working there), or view the
 * account summary IBKR gives Nomad, which only they see.
 */
import { getAddress, isAddress, keccak256, verifyMessage, type Hex } from "viem";
import { json, rateLimited } from "@/lib/server/account-routes";
import { viewerAccount } from "@/lib/server/viewer";
import { bindSignIn } from "@/lib/server/sign-in-guard";
import { agentEnv } from "@/lib/server/agent-api";
import { mainAccountOf } from "@/lib/server/agent-exec";
import { ibkrAccounts, IbNotLinked } from "@/lib/server/ibkr-account";
import { readTools } from "@/lib/server/ibkr-tools";
import { ibkrMessage, type IbAction } from "@/lib/ibkr/shared";
import { WEBSITE } from "@/lib/site";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const on = () => process.env.AGENT_IBKR !== "off";

export async function GET(req: Request) {
  if (await rateLimited(req, "ibkr-status", 60)) return json({ error: "Too many requests. Wait a minute." }, 429);
  const env = agentEnv();
  if (!env || !on()) return json({ ready: false });
  // Which brokers someone connected, and their agents' limits there, are only for them.
  const owner = await viewerAccount(req);
  if (!owner) return json({ ready: true, signedOut: true });
  const [status, agents] = await Promise.all([ibkrAccounts({ redis: env.redis, secret: env.secret }).status(owner), env.store.ofOwner(owner)]);
  const working = agents.find((a) => a.ibAccount);
  return json({
    ready: true,
    ...status,
    working: working ? { id: working.id, name: working.name, ...working.ibAccount! } : null,
    eligible: agents.filter((a) => a.template === "blank").map((a) => ({ id: a.id, name: a.name }))
  });
}

export async function POST(req: Request) {
  if (await rateLimited(req, "ibkr", 20)) return json({ error: "Too many tries. Wait a minute." }, 429);
  const env = agentEnv();
  if (!env || !on()) return json({ error: "Interactive Brokers isn't switched on here yet." }, 503);
  let b: { signer?: string; at?: number; signature?: string; action?: string };
  try {
    b = await req.json();
  } catch {
    return json({ error: "Not JSON." }, 400);
  }
  if (b.action !== "connect" && b.action !== "disconnect" && b.action !== "view") return json({ error: "Unknown request." }, 400);
  const action: IbAction = b.action;
  if (typeof b.signer !== "string" || !isAddress(b.signer, { strict: false })) return json({ error: "signer is not an address." }, 400);
  const at = Number(b.at);
  if (!Number.isFinite(at) || Math.abs(Date.now() - at) > 10 * 60_000) return json({ error: "The signature is too old. Try again." }, 400);
  const signer = getAddress(b.signer);
  const ok = typeof b.signature === "string" && (await verifyMessage({ address: signer, message: ibkrMessage(signer, action, at), signature: b.signature as Hex }).catch(() => false));
  if (!ok) return json({ error: "The signature does not match." }, 403);
  if (!(await env.store.lock(`owner-sig:${keccak256(b.signature as Hex)}`, 15 * 60))) return json({ error: "That signature was used already. Try again." }, 409);
  const account = getAddress(await mainAccountOf(signer));
  const ib = ibkrAccounts({ redis: env.redis, secret: env.secret });

  if (action === "connect") {
    try {
      const url = await ib.start(account, process.env.NOMAD_SITE_URL?.trim() || WEBSITE);
      return bindSignIn(json({ url }), "ibkr", url);
    } catch (e) {
      return json({ error: (e as Error).message.slice(0, 200) }, 502);
    }
  }
  if (action === "disconnect") {
    await ib.unlink(account);
    for (const a of await env.store.ofOwner(account)) {
      if (!a.ibAccount) continue;
      delete a.ibAccount;
      await env.store.save(a);
      await env.store.addMove(a.id, { at: Date.now(), text: "Its creator disconnected Interactive Brokers, so it no longer works there. Orders and positions stay in the IBKR account." });
    }
    return json({ linked: false });
  }
  try {
    const s = await ib.session(account);
    const tools = readTools(await s.listTools());
    const pick = (re: RegExp) => tools.find((t) => re.test(t.name));
    const summary = pick(/account_summary|account_balances|balances/);
    const positions = pick(/positions/);
    const read = async (t: typeof summary) => (t ? (await s.call(t.name, {}).catch((e) => `(${(e as Error).message.slice(0, 120)})`)).slice(0, 3000) : null);
    const [sum, pos] = await Promise.all([read(summary), read(positions)]);
    return json({ linked: true, summary: sum, positions: pos });
  } catch (e) {
    if (e instanceof IbNotLinked) return json({ error: e.message, expired: true }, 409);
    return json({ error: `Interactive Brokers did not answer: ${(e as Error).message.slice(0, 160)}` }, 502);
  }
}
