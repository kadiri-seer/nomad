/**
 * A creator's Pons link. GET, with their signed view headers: whether their Launch API key is connected, their agents'
 * launch proposals (a launch on its way is checked with Pons), where each launch's fees go, and which of their agents
 * propose launches or could. POST, signed by their sign-in wallet: connect a key (checked with Pons first), disconnect,
 * approve or decline a proposal, or record that their Pons wallet sent a launch's fees to the agent (checked on chain).
 */
import { getAddress, isAddress, keccak256, verifyMessage, type Address, type Hex } from "viem";
import { json, rateLimited } from "@/lib/server/account-routes";
import { viewerAccount } from "@/lib/server/viewer";
import { agentEnv } from "@/lib/server/agent-api";
import { mainAccountOf, serverClient } from "@/lib/server/agent-exec";
import { grantUsesPons } from "@/lib/agents/wallet";
import { PonsError, PonsNotLinked } from "@/lib/server/pons";
import { ponsFor, ponsOn } from "@/lib/server/pons-env";
import { ponsLogo } from "@/lib/server/pons-logo";
import { approveAction, backAction, connectAction, declineAction, TAX_MAX_BPS, ESCROW_ABI, feesAction, feesToAgentData, HOOK_ABI, KEY_RE, PONS_ESCROW, PONS_FACTORY, PONS_HOOK, PONS_PAIR, PROPOSAL_ID, ponsMessage, type PonsAction, type PonsProposal } from "@/lib/pons/shared";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** Errors Pons gives for a launch it will never take as proposed: the proposal fails instead of waiting. */
const FINAL = new Set(["name_blocked", "moderation_rejected", "invalid_params", "pair_not_approved", "duplicate_launch", "unsupported_image", "image_too_large"]);

/** Where one launch's creator fees go now (read from Pons' hook) and what waits for the agent in the fee escrow. */
async function feesOf(p: PonsProposal) {
  if (p.status !== "launched" || !p.poolId) return null;
  const c = serverClient();
  const [launch, owed] = await Promise.all([
    c.readContract({ address: PONS_HOOK, abi: HOOK_ABI, functionName: "launches", args: [p.poolId] }).catch(() => null),
    c.readContract({ address: PONS_ESCROW, abi: ESCROW_ABI, functionName: "balanceOfToken", args: [p.agentAccount, PONS_PAIR] }).catch(() => null)
  ]);
  const recipient = launch ? (launch[4] as Address) : null;
  return { recipient, toAgent: !!recipient && recipient.toLowerCase() === p.agentAccount.toLowerCase(), agentOwedMicros: owed === null ? null : String(owed) };
}

export async function GET(req: Request) {
  if (await rateLimited(req, "pons-status", 60)) return json({ error: "Too many requests. Wait a minute." }, 429);
  const env = agentEnv();
  if (!env || !ponsOn()) return json({ ready: false });
  const owner = await viewerAccount(req);
  if (!owner) return json({ ready: true, signedOut: true });
  const pons = ponsFor(env);
  const [status, agents, list] = await Promise.all([pons.status(owner), env.store.ofOwner(owner), pons.proposals(owner, 20)]);
  const proposals = [];
  for (const p of list) {
    const now = p.status === "launching" && status.linked ? await pons.refresh(owner, p).catch(() => p) : p;
    proposals.push({ ...now, fees: await feesOf(now) });
  }
  return json({
    ready: true,
    ...status,
    proposals,
    agents: agents.filter((a) => a.template === "blank" && !a.venue).map((a) => ({ id: a.id, name: a.name, account: a.account, salt: String(a.salt), on: !!a.pons, keyReady: grantUsesPons(a.deferredAction) }))
  });
}

export async function POST(req: Request) {
  if (await rateLimited(req, "pons", 20)) return json({ error: "Too many tries. Wait a minute." }, 429);
  const env = agentEnv();
  if (!env || !ponsOn()) return json({ error: "Pons isn't switched on here yet." }, 503);
  let b: { signer?: string; at?: number; signature?: string; action?: string; key?: string; id?: string; tx?: string; taxBps?: unknown; buyback?: unknown };
  try {
    b = await req.json();
  } catch {
    return json({ error: "Not JSON." }, 400);
  }
  const key = typeof b.key === "string" ? b.key.trim() : "";
  const id = typeof b.id === "string" && PROPOSAL_ID.test(b.id) ? b.id : "";
  const tx = typeof b.tx === "string" && /^0x[0-9a-fA-F]{64}$/.test(b.tx) ? (b.tx as Hex) : null;
  // What the creator chooses when approving, within what Pons allows: a creator tax of 0 to 10%, buyback on or off.
  const taxBps = Number(b.taxBps ?? 0);
  const buyback = b.buyback === true;
  if (b.action === "approve" && (!Number.isInteger(taxBps) || taxBps < 0 || taxBps > TAX_MAX_BPS)) return json({ error: "The creator tax must be 0 to 10%." }, 400);
  let action: PonsAction | null = null;
  if (b.action === "connect") {
    if (!KEY_RE.test(key)) return json({ error: "That is not a Pons Launch API key (it starts with pons_live_)." }, 400);
    action = connectAction(key);
  } else if (b.action === "disconnect" || b.action === "view") action = b.action;
  else if (b.action === "approve" && id) action = approveAction(id, taxBps, buyback);
  else if (b.action === "decline" && id) action = declineAction(id);
  else if (b.action === "fees" && id && tx) action = feesAction(id, tx);
  else if (b.action === "back" && id) action = backAction(id);
  if (!action) return json({ error: "Unknown request." }, 400);
  if (typeof b.signer !== "string" || !isAddress(b.signer, { strict: false })) return json({ error: "signer is not an address." }, 400);
  const at = Number(b.at);
  if (!Number.isFinite(at) || Math.abs(Date.now() - at) > 10 * 60_000) return json({ error: "The signature is too old. Try again." }, 400);
  const signer = getAddress(b.signer);
  const ok = typeof b.signature === "string" && (await verifyMessage({ address: signer, message: ponsMessage(signer, action, at), signature: b.signature as Hex }).catch(() => false));
  if (!ok) return json({ error: "The signature does not match." }, 403);
  if (!(await env.store.lock(`owner-sig:${keccak256(b.signature as Hex)}`, 15 * 60))) return json({ error: "That signature was used already. Try again." }, 409);
  const account = getAddress(await mainAccountOf(signer));
  const pons = ponsFor(env);

  if (b.action === "connect") {
    try {
      return json(await pons.link(account, key));
    } catch (e) {
      if (e instanceof PonsError && e.status === 401) return json({ error: "Pons did not accept that key. Make a new one on ponsfamily.com and paste it here." }, 400);
      return json({ error: (e as Error).message.slice(0, 200) }, 502);
    }
  }
  if (b.action === "disconnect") {
    await pons.unlink(account);
    for (const a of await env.store.ofOwner(account)) {
      if (!a.pons) continue;
      delete a.pons;
      await env.store.save(a);
      await env.store.addMove(a.id, { at: Date.now(), text: "Its creator disconnected Pons, so it no longer proposes launches. Tokens it launched stay on Pons, and fees already sent to its wallet are still claimed." });
    }
    return json({ linked: false });
  }
  if (b.action === "view") return json(await pons.status(account));

  // A proposal: only its creator decides, once.
  const p = await pons.get(id);
  const agent = p ? await env.store.get(p.agentId) : null;
  if (!p || !agent || agent.owner.toLowerCase() !== account.toLowerCase()) return json({ error: "No such proposal." }, 404);

  if (b.action === "decline") {
    if (p.status !== "waiting") return json({ error: "That proposal was decided already." }, 409);
    p.status = "declined";
    p.decidedAt = Date.now();
    await pons.save(p);
    await env.store.addMove(p.agentId, { at: Date.now(), text: `Its creator declined launching ${p.name} ($${p.symbol}) on Pons.` });
    return json({ proposal: p });
  }

  if (b.action === "approve") {
    if (p.status !== "waiting") return json({ error: "That proposal was decided already." }, 409);
    if (!(await env.store.lock(`pons-launch:${p.id}`, 120))) return json({ error: "That launch is already starting." }, 409);
    try {
      const next = await pons.launch(account, p, ponsLogo, { taxBps, buyback });
      return json({ proposal: { ...next, fees: await feesOf(next) } });
    } catch (e) {
      if (e instanceof PonsNotLinked) return json({ error: "Connect Pons first." }, 409);
      if (e instanceof PonsError && e.code && FINAL.has(e.code)) {
        p.status = "failed";
        p.error = e.message.slice(0, 200);
        p.decidedAt = Date.now();
        await pons.save(p);
        await env.store.addMove(p.agentId, { at: Date.now(), text: `Its creator approved ${p.name} ($${p.symbol}), but Pons refused the launch: ${p.error}` });
        return json({ error: p.error, proposal: p }, 422);
      }
      const wait = e instanceof PonsError && e.retryAfter ? ` Try again in ${Math.ceil(e.retryAfter / 60)} minute${e.retryAfter > 60 ? "s" : ""}.` : " Try again in a little while.";
      return json({ error: `${(e as Error).message.slice(0, 200)}${wait}` }, 503);
    }
  }

  if (p.status !== "launched" || !p.token) return json({ error: "That token has not launched yet." }, 409);

  // The creator sent this launch's fees back from the agent's wallet: recorded once the chain shows it.
  if (b.action === "back") {
    const f = await feesOf(p);
    if (!f?.recipient) return json({ error: "Pons could not be read just now. Try again." }, 503);
    if (f.toAgent) return json({ error: "Its fees still go to the agent." }, 409);
    delete p.feesToAgent;
    await pons.save(p);
    await env.store.addMove(p.agentId, { at: Date.now(), text: `Its creator took $${p.symbol}'s Pons creator fees back to their own wallet.` });
    return json({ proposal: { ...p, fees: f } });
  }

  // The creator's Pons wallet sent this launch's fees to the agent: checked on chain before it is recorded.
  const c = serverClient();
  const [t, r] = await Promise.all([c.getTransaction({ hash: tx! }).catch(() => null), c.getTransactionReceipt({ hash: tx! }).catch(() => null)]);
  if (!t || !r) return json({ error: "That transaction is not on Robinhood Chain yet. Try again in a few seconds." }, 404);
  if (r.status !== "success" || t.to?.toLowerCase() !== PONS_FACTORY.toLowerCase() || t.input.toLowerCase() !== feesToAgentData(p.token, p.agentAccount).toLowerCase()) return json({ error: "That transaction did not send this token's fees to the agent." }, 400);
  p.feesToAgent = tx!;
  p.feesFrom = getAddress(t.from);
  await pons.save(p);
  await env.store.addMove(p.agentId, { at: Date.now(), text: `Its creator sent $${p.symbol}'s Pons creator fees to its wallet. Nomad claims them for it in USDG each run.`, tx: tx! });
  return json({ proposal: { ...p, fees: await feesOf(p) } });
}
