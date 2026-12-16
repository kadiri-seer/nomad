/**
 * Does TensorGrid accept a Nomad agent's smart wallet? Uses only wallets Nomad's team owns: the throwaway test wallet
 * (owned by a key only Nomad's server holds, deployed, no USDG) and, for sign-in only, a team agent's runner key.
 * Nothing here moves money: sign-in is a signed message, and payments go to TensorGrid's verify route, which checks a
 * signed USDG authorization without sending it. Session tokens are never returned.
 */
import { toModularAccountV2 } from "@alchemy/smart-accounts";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type { Address, Hex } from "viem";
import { json, rateLimited } from "@/lib/server/account-routes";
import { agentEnv, signingAllowed } from "@/lib/server/agent-api";
import { serverClient } from "@/lib/server/agent-exec";
import { sessionSigner } from "@/lib/server/runner-keys";
import { REVIEWERS } from "@/lib/bounties/list";

export const dynamic = "force-dynamic";
const TG = "https://api.tensorgrid.run";

type Res = { status: number; body: unknown; headers?: Record<string, string> };
async function call(path: string, init: { method?: string; body?: unknown; token?: string } = {}): Promise<Res> {
  try {
    const r = await fetch(`${TG}${path}`, {
      method: init.method ?? "GET",
      headers: { "content-type": "application/json", ...(init.token ? { authorization: `Bearer ${init.token}` } : {}) },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      cache: "no-store",
      signal: AbortSignal.timeout(25_000)
    });
    const t = await r.text();
    let body: unknown = t.slice(0, 4000);
    try {
      body = JSON.parse(t);
    } catch {}
    const headers: Record<string, string> = {};
    for (const h of ["x-ratelimit-limit", "x-ratelimit-remaining", "payment-required"]) {
      const v = r.headers.get(h);
      if (v) headers[h] = v.slice(0, 600);
    }
    return { status: r.status, body, headers };
  } catch (e) {
    return { status: 0, body: `error: ${(e as Error).message.slice(0, 200)}` };
  }
}

/** Never let a session token or key out of this route. */
const scrub = (v: unknown): unknown =>
  JSON.parse(JSON.stringify(v ?? null, (k, x) => (typeof x === "string" && /^(tgs_|tgk_|tgp_)/.test(x) ? `${x.slice(0, 4)}…` : k === "token" || k === "secret" ? "…" : x)));

type Signer = { address: Address; signMessage(a: { message: string }): Promise<Hex>; signTypedData(td: never): Promise<Hex> };

async function signIn(signer: Signer) {
  const n = await call("/api/v1/auth/nonce", { method: "POST", body: { address: signer.address } });
  const nb = n.body as { nonce?: string; message?: string };
  if (!nb?.nonce || !nb.message) return { nonce: n };
  const signature = await signer.signMessage({ message: nb.message });
  const v = await call("/api/v1/auth/verify", { method: "POST", body: { nonce: nb.nonce, signature, message: nb.message } });
  const token = (v.body as { token?: string })?.token;
  const out: Record<string, unknown> = { message: nb.message.slice(0, 600), signatureBytes: (signature.length - 2) / 2, verify: { status: v.status, body: scrub(v.body) } };
  if (token) {
    const acct = await call("/api/v1/account", { token });
    out.account = { status: acct.status, body: scrub(acct.body) };
    out.policy = scrub((await call(`/api/v1/policy?payer=${signer.address}`, { token })).body);
    out.signOut = (await call("/api/v1/auth/sessions", { method: "DELETE", token })).status;
  }
  return out;
}

/** Ask for a payer-bound quote, sign its USDG authorization and have TensorGrid verify it (nothing is sent). */
async function verifyPayment(signer: Signer, model: string, inputs: Record<string, unknown>) {
  const q = await call(`/api/v1/x402/${model}`, { method: "POST", body: { payer: signer.address, ...inputs } });
  const accepts = (q.body as { accepts?: { scheme?: string; payTo?: string; asset?: string; maxAmountRequired?: string; extra?: { quote_token?: string; typed_data?: { domain: Record<string, unknown>; types: Record<string, unknown>; primaryType: string; message: Record<string, unknown> } } }[] })?.accepts;
  const exact = accepts?.find((a) => a.scheme === "exact" && a.extra?.typed_data && String(a.asset ?? "").toLowerCase() === "0x5fc5360d0400a0fd4f2af552add042d716f1d168");
  if (!exact?.extra?.typed_data) return { quote: { status: q.status, body: scrub(q.body) } };
  const td = exact.extra.typed_data;
  const { EIP712Domain: _drop, ...types } = td.types as Record<string, unknown>;
  const m = td.message;
  const message = { ...m, value: BigInt(String(m.value)), validAfter: BigInt(String(m.validAfter)), validBefore: BigInt(String(m.validBefore)) };
  const domain = { ...td.domain, chainId: Number(td.domain.chainId) };
  const signature = await signer.signTypedData({ domain, types, primaryType: td.primaryType, message } as never);
  const authorization = { from: m.from, to: m.to, value: String(m.value), validAfter: String(m.validAfter), validBefore: String(m.validBefore), nonce: m.nonce };
  const v = await call("/api/v1/x402/verify", { method: "POST", body: { quote_token: exact.extra.quote_token, authorization, signature } });
  return { payTo: exact.payTo, price: exact.maxAmountRequired, signatureBytes: (signature.length - 2) / 2, verify: { status: v.status, body: scrub(v.body) } };
}

export async function GET(req: Request) {
  if (await rateLimited(req, "tensorgrid-check", 3)) return json({ error: "Too many requests. Wait a minute." }, 429);
  const env = agentEnv();
  if (!env) return json({ error: "Agents are not switched on." }, 503);
  const q = new URL(req.url).searchParams;
  const client = serverClient();
  // The same throwaway smart wallet the Tokyo check deployed: owned by a key only Nomad's server holds, no USDG.
  const throwaway = await toModularAccountV2({ client, owner: sessionSigner(env.secret, "0x000000000000000000000000000000000000dEaD"), salt: 77n });
  const out: Record<string, unknown> = { throwaway: { account: throwaway.address, deployed: !!(await client.getCode({ address: throwaway.address })) } };

  if (q.get("contract")) {
    const addr = q.get("contract")!;
    if (!/^0x[0-9a-fA-F]{40}$/.test(addr)) return json({ error: "bad address" }, 400);
    out.contractCheck = await call(`/api/v1/contract-check/${addr}?chain_id=4663`);
    return json(out);
  }

  if (q.get("signin") === "1") {
    out.ownerSignIn = await signIn(throwaway as unknown as Signer);
    // A team agent's runner key (a session key, not the wallet's owner), sign-in only.
    const mine = (await Promise.all(REVIEWERS.map((r) => env.store.ofOwner(r)))).flat();
    const agent = mine.find((a) => signingAllowed(a));
    if (agent && (await client.getCode({ address: agent.account }))) {
      const acct = await toModularAccountV2({ client, owner: sessionSigner(env.secret, agent.account), accountAddress: agent.account, signerEntity: { entityId: agent.sessionEntityId, isGlobalValidation: false } });
      out.sessionKeySignIn = { agent: agent.id, account: agent.account, ...(await signIn(acct as unknown as Signer)) };
    } else out.sessionKeySignIn = "no team agent with a signing key";
    return json(out);
  }

  if (q.get("pay") === "1") {
    const model = q.get("model") ?? "flux-schnell";
    const inputs = model === "market-scan" ? {} : { prompt: "a small blue square" };
    out.smartWalletPayment = await verifyPayment(throwaway as unknown as Signer, model, inputs);
    // Control: a fresh plain key with no USDG, to see how a good signature from an empty wallet is answered.
    out.plainKeyPayment = await verifyPayment(privateKeyToAccount(generatePrivateKey()) as unknown as Signer, model, inputs);
    return json(out);
  }
  return json({ ...out, use: "?signin=1, ?pay=1[&model=], ?contract=0x…" });
}
