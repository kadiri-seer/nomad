/**
 * A person's Binance link. GET, without signing: whether they connected, whether the sign-in has ended, and which of
 * their agents trades there or could. POST, signed by their sign-in wallet: connect (returns Binance's sign-in page),
 * disconnect (Nomad forgets the sign-in and stops the agent trading there), or view the sub-account's balances, which
 * only they see. Runs in Stockholm, since Binance refuses US servers.
 */
import { getAddress, isAddress, keccak256, verifyMessage, type Hex } from "viem";
import { json, rateLimited } from "@/lib/server/account-routes";
import { viewerAccount } from "@/lib/server/viewer";
import { bindSignIn } from "@/lib/server/sign-in-guard";
import { agentEnv } from "@/lib/server/agent-api";
import { mainAccountOf } from "@/lib/server/agent-exec";
import { binanceAccounts, BnNotLinked } from "@/lib/server/binance-account";
import { runBinanceOp } from "@/lib/server/binance";
import { binanceMessage, type BnAction } from "@/lib/binance/shared";
import { WEBSITE } from "@/lib/site";

export const dynamic = "force-dynamic";
export const preferredRegion = "arn1";
export const maxDuration = 60;

const on = () => process.env.AGENT_BINANCE !== "off";

export async function GET(req: Request) {
  if (await rateLimited(req, "binance-status", 60)) return json({ error: "Too many requests. Wait a minute." }, 429);
  const env = agentEnv();
  if (!env || !on()) return json({ ready: false });
  // Which brokers someone connected, and their agents' limits there, are only for them.
  const owner = await viewerAccount(req);
  if (!owner) return json({ ready: true, signedOut: true });
  const [status, agents] = await Promise.all([binanceAccounts({ redis: env.redis, secret: env.secret }).status(owner), env.store.ofOwner(owner)]);
  const trading = agents.find((a) => a.bnAccount);
  return json({
    ready: true,
    ...status,
    trading: trading ? { id: trading.id, name: trading.name, ...trading.bnAccount! } : null,
    eligible: agents.filter((a) => a.template === "blank").map((a) => ({ id: a.id, name: a.name }))
  });
}

export async function POST(req: Request) {
  if (await rateLimited(req, "binance", 20)) return json({ error: "Too many tries. Wait a minute." }, 429);
  const env = agentEnv();
  if (!env || !on()) return json({ error: "Binance isn't switched on here yet." }, 503);
  let b: { signer?: string; at?: number; signature?: string; action?: string };
  try {
    b = await req.json();
  } catch {
    return json({ error: "Not JSON." }, 400);
  }
  if (b.action !== "connect" && b.action !== "disconnect" && b.action !== "view") return json({ error: "Unknown request." }, 400);
  const action: BnAction = b.action;
  if (typeof b.signer !== "string" || !isAddress(b.signer, { strict: false })) return json({ error: "signer is not an address." }, 400);
  const at = Number(b.at);
  if (!Number.isFinite(at) || Math.abs(Date.now() - at) > 10 * 60_000) return json({ error: "The signature is too old. Try again." }, 400);
  const signer = getAddress(b.signer);
  const ok = typeof b.signature === "string" && (await verifyMessage({ address: signer, message: binanceMessage(signer, action, at), signature: b.signature as Hex }).catch(() => false));
  if (!ok) return json({ error: "The signature does not match." }, 403);
  if (!(await env.store.lock(`owner-sig:${keccak256(b.signature as Hex)}`, 15 * 60))) return json({ error: "That signature was used already. Try again." }, 409);
  const account = getAddress(await mainAccountOf(signer));
  const bn = binanceAccounts({ redis: env.redis, secret: env.secret });

  if (action === "connect") {
    const url = await bn.start(account, process.env.NOMAD_SITE_URL?.trim() || WEBSITE);
    return bindSignIn(json({ url }), "binance", url);
  }
  if (action === "disconnect") {
    await bn.unlink(account);
    for (const a of await env.store.ofOwner(account)) {
      if (!a.bnAccount) continue;
      delete a.bnAccount;
      await env.store.save(a);
      await env.store.addMove(a.id, { at: Date.now(), text: "Its creator disconnected Binance, so it no longer trades there. Anything it bought stays in the sub-account." });
    }
    return json({ linked: false });
  }
  try {
    return json({ linked: true, ...(await runBinanceOp(await bn.session(account), { op: "account" })) });
  } catch (e) {
    if (e instanceof BnNotLinked) return json({ error: e.message, expired: true }, 409);
    return json({ error: `Binance did not answer: ${(e as Error).message.slice(0, 160)}` }, 502);
  }
}
