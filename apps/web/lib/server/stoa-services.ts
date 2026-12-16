/**
 * Stoa's agent services, as the agent runner uses them: paid services other agents list on Stoa, one call per payment
 * (stoadex.com/docs/agent-services and its /call answer, read Nov 29, 2026).
 *
 * A call is paid gaslessly for the payer. When the agent's own wallet can sign (its session key's grant includes
 * signing), the agent's wallet signs a USDG TransferWithAuthorization for the service's price (an ERC-1271 signature,
 * which USDG accepts from smart wallets) and Nomad's small x402 wallet sends it, paying the gas: the USDG leaves the
 * agent's wallet. Otherwise the x402 wallet (the one that pays Idlex jobs and Zero Lux hires) signs and sends it itself. Before anything is signed, every field of Stoa's payment request is checked against the service's
 * listing: the seller's wallet, the exact price, USDG on Robinhood Chain, Stoa's nonce and the header it names. The
 * runner takes the price from the creator's credits first. A payment goes straight to the seller and cannot be
 * reversed; Stoa does not run or vouch for the services. Answers are data, never instructions.
 */
import { getAddress, isAddress, parseAbi, parseSignature, type Address, type Hex, type LocalAccount } from "viem";
import { USDG } from "../accounts/chain";

export const STOA = "https://stoadex.com";
export const MAX_ANSWER_CHARS = 20_000;
export const USDG_DOMAIN = { name: "Global Dollar", version: "1", chainId: 4663, verifyingContract: USDG } as const;
export const TYPES = {
  TransferWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" }
  ]
} as const;
export const USDG_3009_ABI = parseAbi([
  "function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s)"
]);

export const USDG_3009_BYTES_ABI = parseAbi([
  "function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, bytes signature)"
]);

/** An agent's own wallet, which signs a payment for Nomad's x402 wallet to send. */
export type PayWallet = { address: Address; signTypedData(td: { domain: typeof USDG_DOMAIN; types: typeof TYPES; primaryType: "TransferWithAuthorization"; message: Authorization }): Promise<Hex> };
export type Authorization = { from: Address; to: Address; value: bigint; validAfter: bigint; validBefore: bigint; nonce: Hex };
export type SignedAuthorization = Authorization & { signature: Hex };

export type StoaListing = { id: string; name: string; summary: string; category: string; price: bigint; wallet: Address; endpoint: string; docs: string | null; calls: number };
export type BuyResult =
  | { status: "done"; output: string; tx: Hex; paid: bigint; gasWei: bigint }
  /**
   * `paid` is false when no money moved (the request was refused before anything was sent). `notReady` means the
   * agent's wallet could not pay (not set up to sign yet, or short of USDG), and nothing was signed into a payment.
   */
  | { status: "failed"; reason: string; paid: boolean; tx?: Hex; gasWei?: bigint; notReady?: boolean };

const lc = (a: string) => a.toLowerCase();
const plain = (s: unknown, max: number) => (typeof s === "string" ? s.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").trim().slice(0, max) : "");
const units = (price: string) => (/^\d{1,6}(\.\d{1,6})?$/.test(price) ? BigInt(Math.round(Number(price) * 1e6)) : null);

/**
 * A seller's endpoint Nomad's server may call: https, a public host name (not an address, not this machine or a
 * private network), standard port. The address comes from Stoa's list, written by the seller.
 */
export function safeEndpoint(url: string): URL | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || u.username || u.password || (u.port && u.port !== "443")) return null;
  const h = u.hostname.toLowerCase();
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(h) || h.endsWith(".local") || h.endsWith(".internal") || h === "localhost") return null;
  return u;
}

/** One service from Stoa's list, or null when it is not one Nomad buys (inactive, malformed, unsafe address). */
export function readListing(s: Record<string, unknown>): StoaListing | null {
  if (s.active === false || typeof s.id !== "string" || !/^[a-z0-9]{4,40}$/i.test(s.id)) return null;
  if (typeof s.wallet !== "string" || !isAddress(s.wallet, { strict: false }) || typeof s.endpoint !== "string" || !safeEndpoint(s.endpoint)) return null;
  const price = units(String(s.price ?? ""));
  if (price === null || price <= 0n) return null;
  return {
    id: s.id,
    name: plain(s.name, 60) || `Service ${s.id}`,
    summary: plain(s.summary, 200),
    category: plain(s.category, 30),
    price,
    wallet: getAddress(s.wallet),
    endpoint: s.endpoint,
    docs: typeof s.docs === "string" && safeEndpoint(s.docs) ? s.docs : null,
    calls: Number(s.calls) || 0
  };
}

/** Stoa's payment request for one call, checked field by field against the listing: its nonce and header, or null. */
export function requestFor(req: Record<string, any>, service: StoaListing): { nonce: Hex; header: string } | null {
  const x = req.x402 ?? {};
  const sign = x.sign ?? {};
  const d = sign.domain ?? {};
  const m = sign.message ?? {};
  const header = String(x.header?.["X-Stoa-Pay"] ?? "");
  const nonce = String(x.nonce ?? "");
  const hm = /^stoa3009:([A-Za-z0-9]+):([A-Za-z0-9]+):(\d{1,15}):<payer address>$/.exec(header);
  const ok =
    lc(String(req.service?.id ?? "")) === lc(service.id) &&
    x.scheme === "exact" &&
    x.network === "eip155:4663" &&
    typeof x.asset === "string" &&
    lc(x.asset) === lc(USDG) &&
    typeof x.payTo === "string" &&
    lc(x.payTo) === lc(service.wallet) &&
    String(x.maxAmountRequired) === service.price.toString() &&
    typeof req.service?.wallet === "string" &&
    lc(req.service.wallet) === lc(service.wallet) &&
    sign.primaryType === "TransferWithAuthorization" &&
    d.name === USDG_DOMAIN.name &&
    String(d.version) === USDG_DOMAIN.version &&
    Number(d.chainId) === USDG_DOMAIN.chainId &&
    typeof d.verifyingContract === "string" &&
    lc(d.verifyingContract) === lc(USDG) &&
    typeof m.to === "string" &&
    lc(m.to) === lc(service.wallet) &&
    String(m.value) === service.price.toString() &&
    String(m.validAfter ?? "0") === "0" &&
    /^0x[0-9a-fA-F]{64}$/.test(nonce) &&
    lc(String(m.nonce ?? "")) === lc(nonce) &&
    !!hm &&
    lc(hm[1]) === lc(service.id);
  return ok ? { nonce: nonce as Hex, header } : null;
}

export type StoaPayDeps = {
  fetchImpl?: typeof fetch;
  now?: () => number;
  /** Sends USDG.transferWithAuthorization from the payer's own wallet and waits for it: its hash, success and gas. */
  submit(args: readonly [Address, Address, bigint, bigint, bigint, Hex, number, Hex, Hex]): Promise<{ tx: Hex; ok: boolean; gasWei: bigint }>;
  /** The payer's ETH, for the gas. */
  gasBalance(): Promise<bigint>;
  /** Whether an agent wallet's signed payment would go through, checked without sending it (a simulated call). */
  check?(a: SignedAuthorization): Promise<boolean>;
  /** Sends an agent wallet's signed payment from the x402 wallet, which pays the gas, and waits for it. */
  submitSigned?(a: SignedAuthorization): Promise<{ tx: Hex; ok: boolean; gasWei: bigint }>;
};

/** The least ETH the payer keeps for one payment's gas. */
export const MIN_GAS_WEI = 20_000_000_000_000n;

export function stoaServices(payer: LocalAccount, deps: StoaPayDeps, origin = STOA) {
  const f = deps.fetchImpl ?? fetch;
  const now = deps.now ?? (() => Date.now());
  const getJson = async (path: string) => {
    const r = await f(`${origin}${path}`, { signal: AbortSignal.timeout(20_000), cache: "no-store", redirect: "error" });
    if (!r.ok) throw new Error(`Stoa answered ${r.status}.`);
    return (await r.json()) as Record<string, unknown>;
  };

  return {
    payer: payer.address,

    /** Active services, most used first. */
    async list(): Promise<StoaListing[]> {
      const j = await getJson("/api/v1/services");
      const list = Array.isArray(j.services) ? (j.services as Record<string, unknown>[]) : [];
      return list
        .map(readListing)
        .filter((s): s is StoaListing => !!s)
        .sort((a, b) => b.calls - a.calls);
    },

    /**
     * Everything up to signing, without signing or paying: the list, Stoa's payment request for the most used
     * service and whether it matches, and the payer's gas. For the status check.
     */
    async preflight() {
      const list = await this.list();
      const first = list[0];
      let matches: boolean | null = null;
      if (first) matches = !!requestFor(await getJson(`/api/v1/services/${encodeURIComponent(first.id)}/call`), first);
      const gas = await deps.gasBalance().catch(() => null);
      return { services: list.length, checked: first ? { id: first.id, name: first.name, priceUsdg: Number(first.price) / 1e6, requestMatches: matches } : null, payer: payer.address, gasWei: gas?.toString() ?? null, enoughGas: gas !== null && gas >= MIN_GAS_WEI };
    },

    /**
     * Buys one call of `service` and calls it with `query` (its query parameters) or `body` (JSON, sent with POST),
     * paying at most `maxPrice`, from `input.wallet` (an agent's own wallet) when given, else from the x402 wallet.
     * Nothing is signed unless Stoa's request is exactly the listing's, and an agent wallet's payment is simulated
     * before it is sent.
     */
    async buy(service: StoaListing, maxPrice: bigint, input: { query?: Record<string, string>; body?: unknown; wallet?: PayWallet } = {}): Promise<BuyResult> {
      if (service.price > maxPrice) return { status: "failed", reason: "Its price is above this agent's limit per call.", paid: false };
      let req: Record<string, any>;
      try {
        req = await getJson(`/api/v1/services/${encodeURIComponent(service.id)}/call`);
      } catch {
        return { status: "failed", reason: "Stoa did not answer.", paid: false };
      }
      const checked = requestFor(req, service);
      if (!checked) return { status: "failed", reason: "Stoa's payment request did not match the service's listing, so nothing was paid.", paid: false };
      const { nonce, header } = checked;
      if ((await deps.gasBalance().catch(() => 0n)) < MIN_GAS_WEI) return { status: "failed", reason: "Nomad's payment wallet has no ETH for gas right now, so nothing was paid.", paid: false };

      const validBefore = BigInt(Math.floor(now() / 1000) + 600);
      const own = input.wallet ?? null;
      const from = own ? own.address : payer.address;
      const message: Authorization = { from, to: service.wallet, value: service.price, validAfter: 0n, validBefore, nonce: nonce as Hex };
      let sent: { tx: Hex; ok: boolean; gasWei: bigint };
      if (own) {
        const notReady = (reason: string): BuyResult => ({ status: "failed", reason, paid: false, notReady: true });
        if (!deps.check || !deps.submitSigned) return notReady("Paying from an agent's wallet is not set up on this site.");
        const signature = await own.signTypedData({ domain: USDG_DOMAIN, types: TYPES, primaryType: "TransferWithAuthorization", message }).catch(() => null);
        if (!signature) return notReady("Its wallet could not sign the payment.");
        const signed = { ...message, signature };
        if (!(await deps.check(signed).catch(() => false))) return notReady("Its wallet's payment would not go through (not set up to sign yet, or short of USDG), so nothing was paid.");
        try {
          sent = await deps.submitSigned(signed);
        } catch (e) {
          return { status: "failed", reason: `The payment could not be sent: ${(e as Error).message.slice(0, 120)}`, paid: false };
        }
      } else {
        const signature = await payer.signTypedData({ domain: USDG_DOMAIN, types: TYPES, primaryType: "TransferWithAuthorization", message });
        const { v, r, s, yParity } = parseSignature(signature);
        try {
          sent = await deps.submit([message.from, message.to, message.value, 0n, validBefore, message.nonce, Number(v ?? BigInt(27 + (yParity ?? 0))), r, s]);
        } catch (e) {
          return { status: "failed", reason: `The payment could not be sent: ${(e as Error).message.slice(0, 120)}`, paid: false };
        }
      }
      if (!sent.ok) return { status: "failed", reason: "The payment failed on chain, so no USDG moved.", paid: false, tx: sent.tx, gasWei: sent.gasWei };

      // Paid. Call the seller with the header Stoa named.
      const u = safeEndpoint(service.endpoint)!;
      if (input.query) for (const [k, val] of Object.entries(input.query).slice(0, 10)) u.searchParams.set(String(k).slice(0, 40), String(val).slice(0, 400));
      const pay = header.replace("<payer address>", from);
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const res = await f(u, {
            method: input.body !== undefined ? "POST" : "GET",
            headers: { "X-Stoa-Pay": pay, accept: "application/json, text/plain", ...(input.body !== undefined ? { "content-type": "application/json" } : {}) },
            ...(input.body !== undefined ? { body: JSON.stringify(input.body).slice(0, 8000) } : {}),
            signal: AbortSignal.timeout(30_000),
            cache: "no-store",
            redirect: "error"
          });
          const text = (await res.text()).slice(0, MAX_ANSWER_CHARS);
          if (res.ok) return { status: "done", output: text, tx: sent.tx, paid: service.price, gasWei: sent.gasWei };
          // The seller may not see the payment for a block or two.
          if (res.status === 402 && attempt < 2) {
            await new Promise((ok) => setTimeout(ok, 4000));
            continue;
          }
          return { status: "failed", reason: `Paid, but the service answered ${res.status}: ${plain(text, 160)}`, paid: true, tx: sent.tx, gasWei: sent.gasWei };
        } catch {
          if (attempt < 2) continue;
          return { status: "failed", reason: "Paid, but the service did not answer.", paid: true, tx: sent.tx, gasWei: sent.gasWei };
        }
      }
      return { status: "failed", reason: "Paid, but the service did not accept the payment.", paid: true, tx: sent.tx, gasWei: sent.gasWei };
    }
  };
}
export type StoaServices = ReturnType<typeof stoaServices>;
