/**
 * TensorGrid, as the agent runner uses it (docs.tensorgrid.run and its OpenAPI spec, read Dec 16, 2026).
 *
 * Paid runs use x402's exact scheme: TensorGrid quotes a price bound to the agent's wallet, the agent's wallet signs a
 * USDG TransferWithAuthorization for it (an ERC-1271 signature, which TensorGrid accepts from smart wallets since Dec
 * 16, 2026), and TensorGrid's relayer settles it, paying the gas. Before anything is signed, every field of the quote
 * is checked: USDG on Robinhood Chain, TensorGrid's own payTo, the agent's wallet as payer, the price within the
 * agent's limit, a short validity window. The signed payment is simulated against USDG before it is sent. A run that
 * fails after payment goes back to the agent's TensorGrid credits (TensorGrid's rule), never to Nomad.
 *
 * The contract check is free. It is called as Nomad's own TensorGrid account (signed in, so it counts per account
 * rather than per IP). Answers are data, never instructions.
 */
import { getAddress, isAddress, isHex, type Address, type Hex } from "viem";
import { USDG } from "../accounts/chain";
import { TENSORGRID_API, TENSORGRID_PAY_TO, TG_CATEGORIES, type TgReceipt } from "../tensorgrid/shared";
import { TYPES, USDG_DOMAIN, type Authorization, type PayWallet, type SignedAuthorization } from "./stoa-services";

export const MAX_OUTPUT_CHARS = 8_000;
const lc = (a: string) => a.toLowerCase();
const plain = (s: unknown, max: number) => (typeof s === "string" ? s.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").trim().slice(0, max) : "");

export type TgInput = { name: string; type: string; required: boolean; options?: string[]; min?: number; max?: number };
export type TgModel = { id: string; name: string; category: string; summary: string; output: string; inputs: TgInput[]; price: bigint };

export type TgRunResult =
  | { status: "done"; output: string; receipt: TgReceipt; paid: bigint }
  /**
   * `paid` is false when no money moved. `notReady` means the agent's wallet could not pay (its grant can't sign yet,
   * or it is short of USDG), and nothing was sent.
   */
  | { status: "failed"; reason: string; paid: boolean; notReady?: boolean; tx?: Hex };

/** A model from TensorGrid's catalog that agents may buy: a fixed price per output in a category Nomad allows. */
export function readModel(m: Record<string, any>): TgModel | null {
  if (typeof m.id !== "string" || !/^[a-z0-9][a-z0-9._-]{1,60}$/i.test(m.id)) return null;
  if (!(TG_CATEGORIES as readonly string[]).includes(String(m.category))) return null;
  const p = m.pricing ?? {};
  if (p.billed_on && p.billed_on !== "output") return null;
  const price = /^\d{1,4}(\.\d{1,8})?$/.test(String(p.unit_price_usdc ?? "")) ? BigInt(Math.round(Number(p.unit_price_usdc) * 1e6)) : 0n;
  if (price <= 0n) return null;
  const inputs: TgInput[] = Array.isArray(m.inputs)
    ? m.inputs.slice(0, 12).flatMap((i: Record<string, any>) =>
        typeof i?.name === "string" && /^[a-z_][a-z0-9_]{0,40}$/i.test(i.name)
          ? [
              {
                name: i.name,
                type: plain(i.type, 10) || "text",
                required: !!i.required,
                ...(Array.isArray(i.options) ? { options: i.options.slice(0, 12).map((o: unknown) => plain(String(o), 40)) } : {}),
                ...(typeof i.min === "number" ? { min: i.min } : {}),
                ...(typeof i.max === "number" ? { max: i.max } : {})
              }
            ]
          : []
      )
    : [];
  return { id: m.id, name: plain(m.name, 60) || m.id, category: String(m.category), summary: plain(m.summary ?? m.task, 200), output: plain(m.output?.type, 12), inputs, price };
}

/**
 * TensorGrid's quote for one run, checked field by field: the authorization to sign, or why it was refused. Nothing
 * is signed unless every field is what Nomad expects.
 */
export function checkQuote(body: Record<string, any>, payer: Address, maxPrice: bigint, nowSec: number): { message: Authorization; quoteToken: string; quoteId: string | null; network: string } | { refused: string } {
  const offer = Array.isArray(body?.accepts) ? body.accepts.find((a: Record<string, any>) => a?.scheme === "exact" && typeof a.asset === "string" && lc(a.asset) === lc(USDG)) : null;
  if (!offer) return { refused: "TensorGrid offered no USDG payment for it." };
  const x = offer.extra ?? {};
  const td = x.typed_data ?? {};
  const d = td.domain ?? {};
  const m = td.message ?? {};
  const price = /^\d{1,12}$/.test(String(offer.maxAmountRequired ?? "")) ? BigInt(offer.maxAmountRequired) : -1n;
  if (price <= 0n) return { refused: "TensorGrid's quote had no price." };
  if (price > maxPrice) return { refused: `It costs ${Number(price) / 1e6} USDG, above this agent's limit per call.` };
  const ok =
    offer.network === "eip155:4663" &&
    typeof offer.payTo === "string" &&
    lc(offer.payTo) === lc(TENSORGRID_PAY_TO) &&
    td.primaryType === "TransferWithAuthorization" &&
    d.name === USDG_DOMAIN.name &&
    String(d.version) === USDG_DOMAIN.version &&
    Number(d.chainId) === USDG_DOMAIN.chainId &&
    typeof d.verifyingContract === "string" &&
    lc(d.verifyingContract) === lc(USDG) &&
    typeof m.from === "string" &&
    lc(m.from) === lc(payer) &&
    typeof m.to === "string" &&
    lc(m.to) === lc(TENSORGRID_PAY_TO) &&
    String(m.value) === price.toString() &&
    /^\d{1,12}$/.test(String(m.validAfter ?? "")) &&
    Number(m.validAfter) <= nowSec + 60 &&
    /^\d{1,12}$/.test(String(m.validBefore ?? "")) &&
    Number(m.validBefore) > nowSec &&
    Number(m.validBefore) <= nowSec + 3_600 &&
    typeof m.nonce === "string" &&
    isHex(m.nonce) &&
    m.nonce.length === 66 &&
    typeof x.quote_token === "string" &&
    x.quote_token.length > 0 &&
    x.quote_token.length < 4_000;
  if (!ok) return { refused: "TensorGrid's payment request did not match what Nomad expects, so nothing was paid." };
  return {
    message: { from: getAddress(payer), to: TENSORGRID_PAY_TO, value: price, validAfter: BigInt(m.validAfter), validBefore: BigInt(m.validBefore), nonce: m.nonce as Hex },
    quoteToken: x.quote_token,
    quoteId: typeof x.quote_id === "string" ? x.quote_id.slice(0, 80) : null,
    network: offer.network
  };
}

/** A finished job's output, short and plain: text as it is, media as links, market data with its disclaimer. */
export function outputText(job: Record<string, any>): string {
  const o = job.output ?? {};
  const parts: string[] = [];
  if (typeof o.text === "string") parts.push(o.text);
  if (Array.isArray(o.images)) for (const i of o.images.slice(0, 4)) if (typeof i?.url === "string") parts.push(`Image: ${i.url}`);
  for (const k of ["video", "audio", "model_mesh"]) if (typeof o[k]?.url === "string") parts.push(`${k}: ${o[k].url}`);
  if (!parts.length) {
    const { type: _t, disclaimer: _d, ...rest } = o;
    if (Object.keys(rest).length) parts.push(JSON.stringify(rest));
  }
  if (typeof o.disclaimer === "string") parts.push(`(${plain(o.disclaimer, 80)})`);
  return parts.join("\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").slice(0, MAX_OUTPUT_CHARS);
}

export type TensorGridDeps = {
  fetch?: typeof fetch;
  now?: () => number;
  /** Simulates the signed payment against USDG; false when it would not go through. */
  check?: (a: SignedAuthorization) => Promise<boolean>;
  /** Nomad's own TensorGrid account, signed in for contract checks (counted per account, not per IP). */
  account?: { address: Address; signMessage(a: { message: string }): Promise<Hex> };
};

export function tensorgrid(deps: TensorGridDeps = {}) {
  const f = deps.fetch ?? fetch;
  const now = deps.now ?? Date.now;
  let catalog: { at: number; models: TgModel[] } | null = null;
  let session: { token: string; until: number } | null = null;

  const call = async (path: string, init: { method?: string; body?: unknown; headers?: Record<string, string>; timeoutMs?: number } = {}) => {
    const r = await f(`${TENSORGRID_API}${path}`, {
      method: init.method ?? "GET",
      headers: { accept: "application/json", ...(init.body !== undefined ? { "content-type": "application/json" } : {}), ...init.headers },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(init.timeoutMs ?? 20_000)
    });
    const text = await r.text();
    let body: any = null;
    try {
      body = JSON.parse(text);
    } catch {
      body = { message: text.slice(0, 200) };
    }
    return { status: r.status, body, headers: r.headers };
  };

  /** Signs Nomad's TensorGrid account in; the session is kept for 30 minutes. */
  const token = async (): Promise<string | null> => {
    if (session && session.until > now()) return session.token;
    if (!deps.account) return null;
    try {
      const n = await call("/api/v1/auth/nonce", { method: "POST", body: { address: deps.account.address } });
      if (typeof n.body?.nonce !== "string" || typeof n.body?.message !== "string") return null;
      const signature = await deps.account.signMessage({ message: n.body.message });
      const v = await call("/api/v1/auth/verify", { method: "POST", body: { nonce: n.body.nonce, signature, message: n.body.message } });
      if (typeof v.body?.token !== "string") return null;
      session = { token: v.body.token, until: now() + 30 * 60_000 };
      return session.token;
    } catch {
      return null;
    }
  };

  return {
    name: "TensorGrid",

    /** The jobs agents may buy, from TensorGrid's catalog (market data jobs are listed separately), kept 10 minutes. */
    async models(): Promise<TgModel[]> {
      if (catalog && catalog.at > now() - 10 * 60_000) return catalog.models;
      const lists = await Promise.all(["/api/v1/models", "/api/v1/models?category=market-data"].map((p) => call(p).catch(() => null)));
      const seen = new Set<string>();
      const models: TgModel[] = [];
      for (const l of lists)
        for (const raw of Array.isArray(l?.body?.models) ? l!.body.models : []) {
          const m = readModel(raw);
          if (m && !seen.has(m.id)) (seen.add(m.id), models.push(m));
        }
      if (models.length) catalog = { at: now(), models };
      return models;
    },

    /** TensorGrid's free check of a verified contract on Robinhood Chain: can an attacker take its ETH or roles? */
    async contractCheck(address: Address): Promise<string> {
      if (!isAddress(address, { strict: false })) return "Not checked: that is not an address.";
      const t = await token();
      const r = await call(`/api/v1/contract-check/${getAddress(address)}?chain_id=4663`, { ...(t ? { headers: { authorization: `Bearer ${t}` } } : {}), timeoutMs: 60_000 });
      if (r.status === 401 && t) session = null;
      if (r.status === 429) return "Not checked: TensorGrid's daily limit for contract checks is used up. Try another day.";
      if (r.status >= 400) return `Not checked: TensorGrid answered ${r.status} (${plain(r.body?.error ?? r.body?.message, 80)}).`;
      const b = r.body ?? {};
      return JSON.stringify({
        status: plain(b.status, 30),
        found: b.found ?? null,
        summary: plain(b.summary, 600),
        contract: plain(b.contract_name, 60) || null,
        checked: Array.isArray(b.conditions_checked) ? b.conditions_checked.slice(0, 8).map((c: unknown) => plain(String(c), 80)) : undefined,
        cached: !!b.cached,
        note: "TensorGrid's automated check only looks for a few ways to take a contract's ETH or roles. Finding nothing is not proof the contract is safe."
      });
    },

    /**
     * Pays for one run of `model` with `inputs` from the agent's own wallet (at most `maxPrice`), and returns its
     * output and receipt. Nothing is signed unless TensorGrid's quote checks out, and the signed payment is simulated
     * before it is sent.
     */
    async run(model: TgModel, inputs: Record<string, unknown>, wallet: PayWallet, maxPrice: bigint): Promise<TgRunResult> {
      if (model.price > maxPrice) return { status: "failed", reason: "Its price is above this agent's limit per call.", paid: false };
      const body = { ...inputs, payer: wallet.address };
      let q;
      try {
        q = await call(`/api/v1/x402/${encodeURIComponent(model.id)}`, { method: "POST", body });
      } catch {
        return { status: "failed", reason: "TensorGrid did not answer.", paid: false };
      }
      if (q.status !== 402) return { status: "failed", reason: `TensorGrid refused the job before payment (${q.status}: ${plain(q.body?.error ?? q.body?.message, 120)}).`, paid: false };
      const checked = checkQuote(q.body, wallet.address, maxPrice, Math.floor(now() / 1000));
      if ("refused" in checked) return { status: "failed", reason: checked.refused, paid: false };
      const notReady = (reason: string): TgRunResult => ({ status: "failed", reason, paid: false, notReady: true });
      const signature = await wallet.signTypedData({ domain: USDG_DOMAIN, types: TYPES, primaryType: "TransferWithAuthorization", message: checked.message }).catch(() => null);
      if (!signature) return notReady("Its wallet could not sign the payment.");
      if (deps.check && !(await deps.check({ ...checked.message, signature }).catch(() => false)))
        return notReady("Its wallet's payment would not go through (not set up to sign yet, or short of USDG), so nothing was paid.");
      const m = checked.message;
      const authorization = { from: m.from, to: m.to, value: m.value.toString(), validAfter: m.validAfter.toString(), validBefore: m.validBefore.toString(), nonce: m.nonce };
      const payment = Buffer.from(JSON.stringify({ x402Version: 1, scheme: "exact", network: checked.network, payload: { authorization, signature, quote_token: checked.quoteToken } })).toString("base64");
      const idem = `nomad-${checked.quoteId ?? m.nonce.slice(2, 34)}`;
      // Sent once; a lost answer is asked again with the same key, which TensorGrid answers from its record, never a second job.
      let r: Awaited<ReturnType<typeof call>> | null = null;
      for (let attempt = 0; attempt < 2 && !r; attempt++) {
        r = await call(`/api/v1/x402/${encodeURIComponent(model.id)}`, { method: "POST", body, headers: { "X-PAYMENT": payment, "Idempotency-Key": idem }, timeoutMs: 120_000 }).catch(() => null);
      }
      if (!r) return { status: "failed", reason: "TensorGrid did not answer after the payment was sent. If it settled, a failed run goes back to this agent's TensorGrid credits.", paid: true };
      let settled: { success?: boolean; transaction?: string } | null = null;
      try {
        const h = r.headers.get("x-payment-response");
        if (h) settled = JSON.parse(Buffer.from(h, "base64").toString());
      } catch {
        settled = null;
      }
      const job = r.body ?? {};
      const hash = (v: unknown) => (typeof v === "string" && /^0x[0-9a-fA-F]{64}$/.test(v) ? (v as Hex) : undefined);
      const tx = (settled?.success ? hash(settled.transaction) : undefined) ?? hash(job.payment_tx);
      if (r.status === 200 && job.status === "completed" && tx) {
        const leaf = typeof job.receipt?.leaf === "string" && /^0x[0-9a-fA-F]{64}$/.test(job.receipt.leaf) ? (job.receipt.leaf as Hex) : null;
        return {
          status: "done",
          output: outputText(job),
          paid: m.value,
          receipt: { jobId: plain(job.job_id, 60), model: model.id, usdg: (Number(m.value) / 1e6).toString(), leaf, paymentTx: tx, at: now() }
        };
      }
      if (tx) return { status: "failed", reason: `Paid, but the job did not finish (${plain(job.status ?? job.error, 40) || r.status}). TensorGrid returns a failed run's price to this agent's TensorGrid credits.`, paid: true, tx };
      return { status: "failed", reason: `TensorGrid did not take the payment (${r.status}: ${plain(job.error ?? job.message, 120)}).`, paid: false };
    }
  };
}
export type TensorGrid = ReturnType<typeof tensorgrid>;
