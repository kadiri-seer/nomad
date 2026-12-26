/**
 * A person's Liquid link. GET, with their signed view headers: whether they connected, whether the sign-in has ended,
 * and which of their agents trades there or could. POST, signed by their sign-in wallet: connect (returns Liquid's
 * sign-in page), disconnect (Nomad forgets the sign-in and stops the agent trading there), or view the account
 * summary Liquid gives Nomad and the tools Liquid offers this sign-in, which only they see.
 */
import { getAddress, isAddress, keccak256, verifyMessage, type Hex } from "viem";
import { json, rateLimited } from "@/lib/server/account-routes";
import { viewerAccount } from "@/lib/server/viewer";
import { bindSignIn } from "@/lib/server/sign-in-guard";
import { agentEnv } from "@/lib/server/agent-api";
import { mainAccountOf } from "@/lib/server/agent-exec";
import { liquidAccounts, LqNotLinked } from "@/lib/server/liquid-account";
import { closeTool, lqReads, openTool } from "@/lib/server/liquid-tools";
import { liquidMessage, type LqAction } from "@/lib/liquid/shared";
import { WEBSITE } from "@/lib/site";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const on = () => process.env.AGENT_LIQUID !== "off";

export async function GET(req: Request) {
  if (await rateLimited(req, "liquid-status", 60)) return json({ error: "Too many requests. Wait a minute." }, 429);
  const env = agentEnv();
  if (!env || !on()) return json({ ready: false });
  const owner = await viewerAccount(req);
  if (!owner) return json({ ready: true, signedOut: true });
  const [status, agents] = await Promise.all([liquidAccounts({ redis: env.redis, secret: env.secret }).status(owner), env.store.ofOwner(owner)]);
  const working = agents.find((a) => a.lqAccount);
  return json({
    ready: true,
    ...status,
    working: working ? { id: working.id, name: working.name, ...working.lqAccount! } : null,
    eligible: agents.filter((a) => a.template === "blank").map((a) => ({ id: a.id, name: a.name }))
  });
}

export async function POST(req: Request) {
  if (await rateLimited(req, "liquid", 20)) return json({ error: "Too many tries. Wait a minute." }, 429);
  const env = agentEnv();
  if (!env || !on()) return json({ error: "Liquid isn't switched on here yet." }, 503);
  let b: { signer?: string; at?: number; signature?: string; action?: string };
  try {
    b = await req.json();
  } catch {
    return json({ error: "Not JSON." }, 400);
  }
  if (b.action !== "connect" && b.action !== "disconnect" && b.action !== "view") return json({ error: "Unknown request." }, 400);
  const action: LqAction = b.action;
  if (typeof b.signer !== "string" || !isAddress(b.signer, { strict: false })) return json({ error: "signer is not an address." }, 400);
  const at = Number(b.at);
  if (!Number.isFinite(at) || Math.abs(Date.now() - at) > 10 * 60_000) return json({ error: "The signature is too old. Try again." }, 400);
  const signer = getAddress(b.signer);
  const ok = typeof b.signature === "string" && (await verifyMessage({ address: signer, message: liquidMessage(signer, action, at), signature: b.signature as Hex }).catch(() => false));
  if (!ok) return json({ error: "The signature does not match." }, 403);
  if (!(await env.store.lock(`owner-sig:${keccak256(b.signature as Hex)}`, 15 * 60))) return json({ error: "That signature was used already. Try again." }, 409);
  const account = getAddress(await mainAccountOf(signer));
  const lq = liquidAccounts({ redis: env.redis, secret: env.secret });

  if (action === "connect") {
    try {
      const url = await lq.start(account, process.env.NOMAD_SITE_URL?.trim() || WEBSITE);
      return bindSignIn(json({ url }), "liquid", url);
    } catch (e) {
      return json({ error: (e as Error).message.slice(0, 200) }, 502);
    }
  }
  if (action === "disconnect") {
    await lq.unlink(account);
    for (const a of await env.store.ofOwner(account)) {
      if (!a.lqAccount) continue;
      delete a.lqAccount;
      await env.store.save(a);
      await env.store.addMove(a.id, { at: Date.now(), text: "Its creator disconnected Liquid, so it no longer trades there. Open positions stay in the Liquid account: check them in Liquid." });
    }
    return json({ linked: false });
  }
  try {
    const s = await lq.session(account);
    const all = await s.listTools();
    const reads = lqReads(all);
    const find = (re: RegExp) => reads.find((t) => re.test(t.name) && !(((t.inputSchema ?? {}) as { required?: unknown[] }).required ?? []).length);
    const summary = find(/portfolio|account|balance/) ?? find(/position/);
    const text = summary ? (await s.call(summary.name, {}).catch((e) => `(${(e as Error).message.slice(0, 120)})`)).slice(0, 3000) : null;
    return json({ linked: true, summary: text, tools: { reads: reads.length, open: openTool(all)?.name ?? null, close: closeTool(all)?.name ?? null, all: all.map((t) => t.name).slice(0, 80) } });
  } catch (e) {
    if (e instanceof LqNotLinked) return json({ error: e.message, expired: true }, 409);
    return json({ error: `Liquid did not answer: ${(e as Error).message.slice(0, 160)}` }, 502);
  }
}
