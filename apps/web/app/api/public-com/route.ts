/**
 * A person's Public link. GET, without signing: whether they connected, whether the sign-in has ended,
 * and which of their agents works there or could. POST, signed by their sign-in wallet: connect (returns Public's sign-in
 * page), disconnect (Nomad forgets the sign-in, asks Public to end it, and stops the agent working there), or view the
 * account summary Public gives Nomad, which only they see.
 */
import { getAddress, isAddress, keccak256, verifyMessage, type Hex } from "viem";
import { json, rateLimited } from "@/lib/server/account-routes";
import { viewerAccount } from "@/lib/server/viewer";
import { bindSignIn } from "@/lib/server/sign-in-guard";
import { agentEnv } from "@/lib/server/agent-api";
import { mainAccountOf } from "@/lib/server/agent-exec";
import { publicAccounts, PbNotLinked } from "@/lib/server/public-account";
import { readTools } from "@/lib/server/ibkr-tools";
import { publicMessage, type PbAction } from "@/lib/public-com/shared";
import { WEBSITE } from "@/lib/site";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const on = () => process.env.AGENT_PUBLIC !== "off";

export async function GET(req: Request) {
  if (await rateLimited(req, "public-status", 60)) return json({ error: "Too many requests. Wait a minute." }, 429);
  const env = agentEnv();
  if (!env || !on()) return json({ ready: false });
  // Which brokers someone connected, and their agents' limits there, are only for them.
  const owner = await viewerAccount(req);
  if (!owner) return json({ ready: true, signedOut: true });
  const [status, agents] = await Promise.all([publicAccounts({ redis: env.redis, secret: env.secret }).status(owner), env.store.ofOwner(owner)]);
  const working = agents.find((a) => a.pbAccount);
  return json({
    ready: true,
    ...status,
    working: working ? { id: working.id, name: working.name, ...working.pbAccount! } : null,
    eligible: agents.filter((a) => a.template === "blank").map((a) => ({ id: a.id, name: a.name }))
  });
}

export async function POST(req: Request) {
  if (await rateLimited(req, "public", 20)) return json({ error: "Too many tries. Wait a minute." }, 429);
  const env = agentEnv();
  if (!env || !on()) return json({ error: "Public isn't switched on here yet." }, 503);
  let b: { signer?: string; at?: number; signature?: string; action?: string };
  try {
    b = await req.json();
  } catch {
    return json({ error: "Not JSON." }, 400);
  }
  if (b.action !== "connect" && b.action !== "disconnect" && b.action !== "view") return json({ error: "Unknown request." }, 400);
  const action: PbAction = b.action;
  if (typeof b.signer !== "string" || !isAddress(b.signer, { strict: false })) return json({ error: "signer is not an address." }, 400);
  const at = Number(b.at);
  if (!Number.isFinite(at) || Math.abs(Date.now() - at) > 10 * 60_000) return json({ error: "The signature is too old. Try again." }, 400);
  const signer = getAddress(b.signer);
  const ok = typeof b.signature === "string" && (await verifyMessage({ address: signer, message: publicMessage(signer, action, at), signature: b.signature as Hex }).catch(() => false));
  if (!ok) return json({ error: "The signature does not match." }, 403);
  if (!(await env.store.lock(`owner-sig:${keccak256(b.signature as Hex)}`, 15 * 60))) return json({ error: "That signature was used already. Try again." }, 409);
  const account = getAddress(await mainAccountOf(signer));
  const pb = publicAccounts({ redis: env.redis, secret: env.secret });

  if (action === "connect") {
    try {
      const url = await pb.start(account, process.env.NOMAD_SITE_URL?.trim() || WEBSITE);
      return bindSignIn(json({ url }), "public", url);
    } catch (e) {
      return json({ error: (e as Error).message.slice(0, 200) }, 502);
    }
  }
  if (action === "disconnect") {
    await pb.unlink(account);
    for (const a of await env.store.ofOwner(account)) {
      if (!a.pbAccount) continue;
      delete a.pbAccount;
      await env.store.save(a);
      await env.store.addMove(a.id, { at: Date.now(), text: "Its creator disconnected Public, so it no longer trades there. Orders and holdings stay in the Public account." });
    }
    return json({ linked: false });
  }
  try {
    const s = await pb.session(account);
    const tools = readTools(await s.listTools());
    const pick = (re: RegExp) => tools.find((t) => re.test(t.name));
    const summary = pick(/^get_portfolio$/) ?? pick(/portfolio|account/);
    const positions = pick(/^get_orders$/);
    const read = async (t: typeof summary) => (t ? (await s.call(t.name, {}).catch((e) => `(${(e as Error).message.slice(0, 120)})`)).slice(0, 3000) : null);
    const [sum, pos] = await Promise.all([read(summary), read(positions)]);
    return json({ linked: true, summary: sum, positions: pos });
  } catch (e) {
    if (e instanceof PbNotLinked) return json({ error: e.message, expired: true }, 409);
    return json({ error: `Public did not answer: ${(e as Error).message.slice(0, 160)}` }, 502);
  }
}
