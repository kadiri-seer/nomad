/**
 * A person's Polymarket link. GET (no signature): their session key's address, their Deposit Wallet once connected,
 * what it holds and where to send USDC, and which of their agents bets there. POST: record the wallet after they
 * authorized the session key in their browser ("link"), or get a bridge address to withdraw to ("withdraw-address").
 * Their own signatures go straight to Polymarket; nothing here can move their money.
 */
import { getAddress, isAddress, verifyMessage, type Address, type Hex } from "viem";
import { json, rateLimited } from "@/lib/server/account-routes";
import { agentEnv } from "@/lib/server/agent-api";
import { viewMessage } from "@/lib/agents/shared";
import { PM_BRIDGE, PM_COLLATERAL, pmApi, pmBuilder, pmLinkKey, pmLinkMessage, pmProfileUrl, pmSessionAddress, pmSessionKey, type PmLink } from "@/lib/server/polymarket";

export const dynamic = "force-dynamic";
export const preferredRegion = "arn1";
export const maxDuration = 30;

const bridge = async (path: string, body: unknown) => {
  const code = pmBuilder()?.code;
  const r = await fetch(`${PM_BRIDGE}${path}`, { method: "POST", headers: { "content-type": "application/json", ...(code ? { "X-Builder-Code": code } : {}) }, body: JSON.stringify(body), cache: "no-store" });
  if (!r.ok) throw new Error(`Polymarket's bridge answered ${r.status}`);
  return (await r.json()) as { address?: { evm?: string; svm?: string } };
};

export async function GET(req: Request) {
  if (await rateLimited(req, "polymarket", 60)) return json({ error: "Too many requests. Wait a minute." }, 429);
  const q = new URL(req.url).searchParams;
  const user = q.get("user") ?? "";
  const owner = q.get("owner") ?? "";
  if (!isAddress(user, { strict: false }) || !isAddress(owner, { strict: false })) return json({ error: "user and owner must be addresses." }, 400);
  const env = agentEnv();
  if (!env || process.env.AGENT_POLYMARKET === "off") return json({ ready: false });
  const signer = getAddress(user);
  const builder = pmBuilder();
  const link = await env.store.cacheGet<PmLink>(pmLinkKey(signer));
  const agents = (await env.store.ofOwner(getAddress(owner))).filter((a) => a.signer.toLowerCase() === signer.toLowerCase());
  const trading = agents.find((a) => a.venue === "polymarket");
  // Whether Polymarket takes orders from where this runs (Stockholm), checked at most hourly.
  const geoKey = `pm:server-geo:${process.env.VERCEL_REGION ?? "local"}`;
  let geo = await env.store.cacheGet<{ allowed: boolean; country: string | null }>(geoKey);
  if (!geo) {
    geo = await fetch("https://polymarket.com/api/geoblock", { cache: "no-store" })
      .then((r) => r.json() as Promise<{ blocked?: boolean; country?: string }>)
      .then((g) => ({ allowed: g.blocked === false, country: g.country ?? null }))
      .catch(() => ({ allowed: false, country: null }));
    await env.store.cacheSet(geoKey, geo, geo.allowed ? 3600 : 300);
  }
  const serverAllowed = geo.allowed;
  const base = {
    ready: !!builder && serverAllowed,
    builderSet: !!builder,
    serverAllowed,
    serverCountry: geo.country,
    region: process.env.VERCEL_REGION ?? null,
    session: pmSessionAddress(env.secret, signer),
    collateral: PM_COLLATERAL,
    trading: trading ? { id: trading.id, name: trading.name, perTradeUsd: trading.pmPerTradeUsd ?? null } : null,
    eligible: agents.filter((a) => a.template === "trader" || a.template === "blank").map((a) => ({ id: a.id, name: a.name }))
  };
  if (!link) return json({ ...base, linked: false });
  const wallet = getAddress(link.wallet);
  const api = await pmApi(builder?.code);
  const depositKey = `pm:deposit:${wallet.toLowerCase()}`;
  const [positions, cash, deposit] = await Promise.all([
    api.positions(wallet).catch(() => []),
    api.cash(pmSessionKey(env.secret, signer) as Hex, wallet).catch(() => null),
    (async () => {
      const hit = await env.store.cacheGet<string>(depositKey);
      if (hit) return hit;
      const evm = (await bridge("/deposit", { address: wallet }).catch(() => null))?.address?.evm ?? null;
      if (evm) await env.store.cacheSet(depositKey, evm, 30 * 86_400);
      return evm;
    })()
  ]);
  return json({
    ...base,
    linked: true,
    wallet,
    profile: pmProfileUrl(wallet),
    cashUsd: cash,
    depositAddress: deposit,
    positions: positions.filter((p) => p.size > 0.01).map((p) => ({ title: p.title, outcome: p.outcome, valueUsd: p.valueUsd, pnlUsd: p.valueUsd - p.size * p.avgPrice, redeemable: p.redeemable }))
  });
}

export async function POST(req: Request) {
  if (await rateLimited(req, "polymarket-post", 20)) return json({ error: "Too many requests. Wait a minute." }, 429);
  const env = agentEnv();
  if (!env) return json({ error: "Not set up." }, 503);
  let b: { action?: string; signer?: string; wallet?: string; at?: number; signature?: string; toChainId?: string; toToken?: string; recipient?: string };
  try {
    b = await req.json();
  } catch {
    return json({ error: "Not JSON." }, 400);
  }
  if (typeof b.signer !== "string" || !isAddress(b.signer, { strict: false })) return json({ error: "signer is not an address." }, 400);
  const at = Number(b.at);
  if (!Number.isFinite(at) || Math.abs(Date.now() - at) > 10 * 60_000) return json({ error: "The signature is too old. Try again." }, 400);
  const signer = getAddress(b.signer);
  if (b.action === "link") {
    if (typeof b.wallet !== "string" || !isAddress(b.wallet, { strict: false })) return json({ error: "wallet is not an address." }, 400);
    const wallet = getAddress(b.wallet) as Address;
    const ok = await verifyMessage({ address: signer, message: pmLinkMessage(wallet, signer, at), signature: b.signature as Hex }).catch(() => false);
    if (!ok) return json({ error: "The signature does not match." }, 403);
    await env.store.cacheSet(pmLinkKey(signer), { wallet, session: pmSessionAddress(env.secret, signer), at: Date.now() } satisfies PmLink, 400 * 86_400);
    return json({ ok: true });
  }
  if (b.action === "withdraw-address") {
    const ok = await verifyMessage({ address: signer, message: viewMessage(signer, at), signature: b.signature as Hex }).catch(() => false);
    if (!ok) return json({ error: "The signature does not match." }, 403);
    const link = await env.store.cacheGet<PmLink>(pmLinkKey(signer));
    if (!link) return json({ error: "Connect Polymarket first." }, 409);
    if (!/^\d{1,7}$/.test(b.toChainId ?? "") || !isAddress(b.toToken ?? "", { strict: false }) || !isAddress(b.recipient ?? "", { strict: false })) return json({ error: "Pick a network and an address." }, 400);
    const r = await bridge("/withdraw", { address: link.wallet, toChainId: b.toChainId, toTokenAddress: b.toToken, recipientAddr: b.recipient }).catch(() => null);
    const evm = r?.address?.evm;
    return evm && isAddress(evm, { strict: false }) ? json({ address: getAddress(evm) }) : json({ error: "Polymarket's bridge did not answer. Try again." }, 502);
  }
  return json({ error: "Unknown action." }, 400);
}
