import { describe, expect, it } from "vitest";
import { getAddress, recoverTypedDataAddress, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { USDG } from "../../apps/web/lib/accounts/chain";
import type { AgentRecord } from "../../apps/web/lib/agents/shared";
import { agentStore } from "../../apps/web/lib/server/agents-store";
import { runAgent, type RunnerDeps } from "../../apps/web/lib/server/runner";
import { MIN_GAS_WEI, readListing, safeEndpoint, stoaServices, type BuyResult, type PayWallet, type SignedAuthorization, type StoaListing } from "../../apps/web/lib/server/stoa-services";
import { MemoryRedis } from "../../apps/web/lib/redis";

const payer = privateKeyToAccount(`0x${"55".repeat(32)}`);
const SELLER = getAddress("0x198c5C93259BEacd55862B8bEA0474a78441f995");
const NONCE = "0xc50a50b279769b156fa00620a90af6e16aad74bbb752775d13987f97d9f0c2d1" as Hex;
const TX = `0x${"ab".repeat(32)}` as Hex;
const LISTED = { id: "ed1bd215", name: "Stoa trade brief (example)", summary: "Stoa's safety check plus CoinMarketCap context for one token", category: "analysis", endpoint: "https://stoadex.com/api/v1/services/example/brief", docs: "https://stoadex.com/docs/agent-services", price: "0.01", calls: 0, active: true, wallet: SELLER };

/** Stoa's /call answer, as it was on Nov 29, 2026, for that service. */
const callAnswer = (o: { payTo?: string; value?: string; header?: string; nonce?: string } = {}) => ({
  service: { id: "ed1bd215", name: LISTED.name, endpoint: LISTED.endpoint, price: "0.01", wallet: SELLER },
  pay: { amount: "0.01", token: "USDG", to: SELLER, id: "b3d4dda17ba42c7b", block: 125645893 },
  x402: {
    x402Version: 1,
    scheme: "exact",
    network: "eip155:4663",
    asset: USDG,
    payTo: o.payTo ?? SELLER,
    maxAmountRequired: o.value ?? "10000",
    resource: LISTED.endpoint,
    maxTimeoutSeconds: 3600,
    extra: { name: "Global Dollar", version: "1" },
    nonce: NONCE,
    sign: {
      domain: { name: "Global Dollar", version: "1", chainId: 4663, verifyingContract: USDG },
      primaryType: "TransferWithAuthorization",
      message: { from: "<payer>", to: o.payTo ?? SELLER, value: o.value ?? "10000", validAfter: "0", validBefore: "<unix time, at most 1 hour ahead>", nonce: o.nonce ?? NONCE }
    },
    header: { "X-Stoa-Pay": o.header ?? "stoa3009:ed1bd215:b3d4dda17ba42c7b:125645893:<payer address>" }
  }
});

function fakeStoa(o: { call?: Record<string, unknown>; seller?: (n: number) => Response; listed?: Record<string, unknown>[] } = {}) {
  const seen: { url: string; pay: string | null; method: string }[] = [];
  let sellerCalls = 0;
  const fetchImpl = (async (input: string | URL, init: RequestInit = {}) => {
    const url = String(input);
    seen.push({ url, pay: new Headers(init.headers).get("x-stoa-pay"), method: init.method ?? "GET" });
    if (url === "https://stoadex.com/api/v1/services") return Response.json({ services: o.listed ?? [LISTED] });
    if (url === "https://stoadex.com/api/v1/services/ed1bd215/call") return Response.json(o.call ?? callAnswer());
    if (url.startsWith(LISTED.endpoint)) return o.seller ? o.seller(sellerCalls++) : Response.json({ token: "HOOKR", verdict: "ok" });
    return new Response("no", { status: 404 });
  }) as typeof fetch;
  return { fetchImpl, seen };
}

function client(o: Parameters<typeof fakeStoa>[0] & { gas?: bigint; ok?: boolean; walletOk?: boolean; noWalletPath?: boolean } = {}) {
  const f = fakeStoa(o);
  const submitted: unknown[][] = [];
  const signed: SignedAuthorization[] = [];
  const checked: SignedAuthorization[] = [];
  const s = stoaServices(payer, {
    fetchImpl: f.fetchImpl,
    now: () => 1_800_000_000_000,
    gasBalance: async () => o.gas ?? 10n ** 15n,
    submit: async (args) => (submitted.push([...args]), { tx: TX, ok: o.ok ?? true, gasWei: 50_000_000_000_000n }),
    ...(o.noWalletPath
      ? {}
      : {
          check: async (a: SignedAuthorization) => (checked.push(a), o.walletOk ?? true),
          submitSigned: async (a: SignedAuthorization) => (signed.push(a), { tx: TX, ok: o.ok ?? true, gasWei: 50_000_000_000_000n })
        })
  });
  return { s, f, submitted, signed, checked };
}
/** An agent's smart wallet, here signing with a plain key as its session key would (the bytes are what USDG checks). */
const AGENT_WALLET = getAddress("0x3d15ea4e11cae7cb5dfe30274140c0a5db10054a");
const sessionKey = privateKeyToAccount(`0x${"66".repeat(32)}`);
const agentWallet: PayWallet = { address: AGENT_WALLET, signTypedData: (td) => sessionKey.signTypedData(td) };
const listing = (): StoaListing => readListing(LISTED)!;

describe("Stoa agent services: the list", () => {
  it("reads Stoa's listing and leaves out inactive services and unsafe addresses", () => {
    expect(readListing(LISTED)).toMatchObject({ id: "ed1bd215", price: 10_000n, wallet: SELLER });
    expect(readListing({ ...LISTED, active: false })).toBeNull();
    expect(readListing({ ...LISTED, endpoint: "http://stoadex.com/x" })).toBeNull();
    for (const bad of ["https://127.0.0.1/x", "https://localhost/x", "https://10.0.0.1/x", "https://meta.internal/x", "https://a.b:8443/x", "https://user:pw@stoadex.com/x"]) expect(safeEndpoint(bad), bad).toBeNull();
    expect(safeEndpoint("https://stoadex.com/api/v1/services/example/brief")).not.toBeNull();
  });
});

describe("Stoa agent services: buying one call", () => {
  it("pays the exact price to the listed wallet with Stoa's nonce, then calls the seller with Stoa's header", async () => {
    const { s, f, submitted } = client();
    const r = await s.buy(listing(), 50_000n, { query: { token: "0x14c0a77e792f6c9818888630e95c50cf3b48c979" } });
    expect(r).toMatchObject({ status: "done", tx: TX, paid: 10_000n });
    expect((r as Extract<BuyResult, { status: "done" }>).output).toContain("HOOKR");
    const [from, to, value, validAfter, validBefore, nonce, v, rr, ss] = submitted[0] as [Address, Address, bigint, bigint, bigint, Hex, number, Hex, Hex];
    expect([from, to, value, validAfter, nonce]).toEqual([payer.address, SELLER, 10_000n, 0n, NONCE]);
    expect(Number(validBefore) - 1_800_000_000).toBe(600);
    // The signature is the payer's own, over exactly that transfer.
    const signer = await recoverTypedDataAddress({
      domain: { name: "Global Dollar", version: "1", chainId: 4663, verifyingContract: USDG },
      types: { TransferWithAuthorization: ["from", "to", "value", "validAfter", "validBefore", "nonce"].map((name, i) => ({ name, type: i < 2 ? "address" : i === 5 ? "bytes32" : "uint256" })) },
      primaryType: "TransferWithAuthorization",
      message: { from, to, value, validAfter, validBefore, nonce },
      signature: `${rr}${ss.slice(2)}${v.toString(16)}` as Hex
    });
    expect(signer).toBe(payer.address);
    const call = f.seen.find((x) => x.url.startsWith(LISTED.endpoint))!;
    expect(call.pay).toBe(`stoa3009:ed1bd215:b3d4dda17ba42c7b:125645893:${payer.address}`);
    expect(call.url).toContain("token=0x14c0");
  });

  it("signs nothing when Stoa's request does not match the listing", async () => {
    for (const bad of [{ payTo: "0x2222222222222222222222222222222222222222" }, { value: "20000" }, { header: "stoa3009:other:x:1:<payer address>" }, { nonce: `0x${"00".repeat(32)}` }]) {
      const { s, submitted } = client({ call: callAnswer(bad) });
      expect(await s.buy(listing(), 50_000n), JSON.stringify(bad)).toMatchObject({ status: "failed", paid: false, reason: /did not match/ });
      expect(submitted).toEqual([]);
    }
  });

  it("pays nothing above the agent's limit, with no gas in the wallet, or when the payment fails on chain", async () => {
    expect(await client().s.buy(listing(), 5_000n)).toMatchObject({ status: "failed", paid: false, reason: /above this agent's limit/ });
    expect(await client({ gas: MIN_GAS_WEI - 1n }).s.buy(listing(), 50_000n)).toMatchObject({ status: "failed", paid: false, reason: /no ETH for gas/ });
    expect(await client({ ok: false }).s.buy(listing(), 50_000n)).toMatchObject({ status: "failed", paid: false, reason: /failed on chain/ });
  });

  it("waits while the seller cannot see the payment yet, and says so when a paid call is not answered", async () => {
    const slow = client({ seller: (n) => (n < 1 ? Response.json({ error: "payment not found" }, { status: 402 }) : Response.json({ ok: 1 })) });
    expect(await slow.s.buy(listing(), 50_000n)).toMatchObject({ status: "done" });
    const broken = client({ seller: () => new Response("boom", { status: 500 }) });
    expect(await broken.s.buy(listing(), 50_000n)).toMatchObject({ status: "failed", paid: true, tx: TX, reason: /answered 500/ });
  }, 20_000);
});

describe("Stoa agent services: paying from an agent's own wallet", () => {
  it("the agent's wallet signs, the payment is simulated, then Nomad's wallet sends it; the header names the agent's wallet", async () => {
    const { s, f, submitted, signed, checked } = client();
    expect(await s.buy(listing(), 50_000n, { wallet: agentWallet })).toMatchObject({ status: "done", tx: TX });
    expect(submitted).toEqual([]);
    expect(checked).toHaveLength(1);
    expect(signed[0]).toMatchObject({ from: AGENT_WALLET, to: SELLER, value: 10_000n, validAfter: 0n, nonce: NONCE });
    expect(signed[0].signature).toBe(checked[0].signature);
    expect(f.seen.find((x) => x.url.startsWith(LISTED.endpoint))!.pay).toBe(`stoa3009:ed1bd215:b3d4dda17ba42c7b:125645893:${AGENT_WALLET}`);
  });

  it("sends nothing when the simulated payment would fail, or the site cannot send for a wallet, and says it was not ready", async () => {
    const failing = client({ walletOk: false });
    expect(await failing.s.buy(listing(), 50_000n, { wallet: agentWallet })).toMatchObject({ status: "failed", paid: false, notReady: true });
    expect([failing.signed, failing.submitted]).toEqual([[], []]);
    expect(await client({ noWalletPath: true }).s.buy(listing(), 50_000n, { wallet: agentWallet })).toMatchObject({ status: "failed", paid: false, notReady: true });
  });
});

describe("Stoa agent services: the status check", () => {
  it("checks everything up to signing, and never signs or pays", async () => {
    const { s, submitted } = client();
    expect(await s.preflight()).toMatchObject({ services: 1, checked: { id: "ed1bd215", requestMatches: true }, enoughGas: true, payer: payer.address });
    expect(submitted).toEqual([]);
    expect(await client({ call: callAnswer({ payTo: "0x2222222222222222222222222222222222222222" }) }).s.preflight()).toMatchObject({ checked: { requestMatches: false } });
    expect(await client({ gas: 0n }).s.preflight()).toMatchObject({ enoughGas: false });
  });
});

describe("Stoa agent services: an agent's run", () => {
  const OWNER = getAddress("0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
  const agent = (over: Partial<AgentRecord> = {}): AgentRecord => ({
    id: "4",
    name: "Scout",
    template: "researcher",
    limits: { perTradeUsd: "0.30", tradesPerDay: 3 },
    runEveryHours: 6,
    status: "active",
    owner: OWNER,
    signer: OWNER,
    account: OWNER,
    salt: "1",
    deferredAction: "0x00",
    sessionAddress: OWNER,
    sessionEntityId: 1,
    sessionDeadline: 2_000_000_000,
    packageHash: "0x00",
    mintTx: "0x00",
    createdAt: 0,
    hires: { perDay: 2, maxUsd: "0.25" },
    ...over
  });
  function harness(o: { buy?: (own: boolean) => BuyResult; asks?: Record<string, unknown>[]; credits?: bigint; planted?: boolean; own?: { balance: bigint; setup?: boolean } }) {
    let credits = o.credits ?? 1_000_000n;
    const bought: string[] = [];
    const setups: string[] = [];
    const d: RunnerDeps = {
      store: agentStore(new MemoryRedis()),
      now: () => 1_800_000_000_000,
      credits: { available: async () => credits, charge: async (_o, m) => (credits >= m ? ((credits -= m), true) : false), refund: async (_o, m) => void (credits += m) },
      balanceOf: async () => o.own?.balance ?? 0n,
      quote: async () => {
        throw new Error("no trading here");
      },
      ...(o.own ? { ownWallet: { wallet: async (a: AgentRecord) => (a.sessionSigns ? agentWallet : null), setup: async (a: AgentRecord) => (setups.push(a.id), o.own!.setup ?? false) } } : {}),
      candidates: async () => [],
      sender: async () => ({ send: async () => `0x${"00".repeat(32)}` as Hex }),
      ai: {
        name: "Gemini",
        ask: async () => "nothing",
        withTools: async (_p, _s, _l, extra) => {
          const find = extra!.find((t) => t.declaration.name === "stoa_find_services")!;
          const buy = extra!.find((t) => t.declaration.name === "stoa_buy_service")!;
          const answers = [await find.run({ query: "token brief" })];
          for (const a of o.asks ?? []) answers.push(await buy.run(a));
          return { text: `REPORT: ${answers.join(" | ").slice(0, 4000)}`, used: [], calls: [] };
        }
      },
      idlex: null,
      stoa: {
        list: async () => [listing()],
        buy: async (x, _max, input) => (bought.push(input?.wallet ? `${x.id}:own` : x.id), o.buy ? o.buy(!!input?.wallet) : { status: "done", output: "Brief: steady volume.", tx: TX, paid: x.price, gasWei: 10n ** 12n })
      },
      gasMicros: async () => 30n,
      ...(o.planted ? { venin: async () => ({ planted: 1 }) } : {})
    };
    return { d, bought, setups, credits: () => credits };
  }

  it("buys within the creator's limits, the price and the gas from credits", async () => {
    const h = harness({ asks: [{ id: "ed1bd215", query: { token: "0x14c0" } }] });
    const notes = await runAgent(h.d, agent());
    expect(h.bought).toEqual(["ed1bd215"]);
    expect(h.credits()).toBe(1_000_000n - 10_000n - 30n);
    expect(notes.join("\n")).toMatch(/Bought one call of Stoa service Stoa trade brief \(example\) for 0\.01 USDG/);
  });

  it("tells an agent with its own instructions what paid help it may use, and lets it buy on its own", async () => {
    const h = harness({ asks: [{ id: "ed1bd215" }] });
    const prompts: string[] = [];
    const withTools = h.d.ai!.withTools!;
    h.d.ai = { ...h.d.ai!, withTools: async (p, s, l, extra) => (prompts.push(`${s}\n${p}`), withTools(p, s, l, extra)) };
    await runAgent(h.d, agent({ template: "blank", instructions: "use paid research" }));
    expect(prompts[0]).toMatch(/Paid help your owner allows: up to 2 a day, at most 0\.25 USDG each/);
    expect(prompts[0]).toMatch(/buy Stoa agent services \(stoa_find_services, stoa_buy_service/);
    expect(h.bought).toEqual(["ed1bd215"]);
    const off = harness({});
    const offPrompts: string[] = [];
    const w2 = off.d.ai!.withTools!;
    off.d.ai = { ...off.d.ai!, withTools: async (p, s, l, extra) => (offPrompts.push(p), w2(p, s, l, extra)) };
    await runAgent(off.d, agent({ template: "researcher", hires: undefined })).catch(() => undefined);
    expect(offPrompts[0] ?? "").toMatch(/your owner has not turned it on|^$/);
  });

  it("gives credits back when nothing was paid, keeps them when the payment went through, and shares the day's count with hires", async () => {
    const unpaid = harness({ buy: () => ({ status: "failed", reason: "Stoa did not answer.", paid: false }), asks: [{ id: "ed1bd215" }] });
    await runAgent(unpaid.d, agent());
    expect(unpaid.credits()).toBe(1_000_000n);
    const paid = harness({ buy: () => ({ status: "failed", reason: "Paid, but the service did not answer.", paid: true, tx: TX }), asks: [{ id: "ed1bd215" }] });
    const notes = await runAgent(paid.d, agent());
    expect(paid.credits()).toBe(990_000n);
    expect(notes.join("\n")).toMatch(/Paid 0\.01 USDG for Stoa service .* but it did not answer/);
    const day = harness({ asks: [{ id: "ed1bd215" }, { id: "ed1bd215" }] });
    await runAgent(day.d, agent({ hires: { perDay: 1, maxUsd: "0.25" } }));
    expect(day.bought).toHaveLength(1);
  });

  it("offers nothing when the creator has not turned paid help on, or above the price limit", async () => {
    const off = harness({});
    let tools: unknown[] | undefined;
    off.d.ai!.withTools = async (_p, _s, _l, extra) => ((tools = extra), { text: "REPORT: ok", used: [], calls: [] });
    await runAgent(off.d, agent({ hires: undefined }));
    expect(tools).toEqual([]);
    const cheap = harness({ asks: [{ id: "ed1bd215" }] });
    await runAgent(cheap.d, agent({ hires: { perDay: 2, maxUsd: "0.005" } }));
    expect(cheap.bought).toEqual([]);
  });

  it("pays from the agent's own wallet when it can sign and holds the price: only the gas comes from credits", async () => {
    const h = harness({ asks: [{ id: "ed1bd215" }], own: { balance: 20_000n } });
    const notes = await runAgent(h.d, agent({ sessionSigns: true }));
    expect(h.bought).toEqual(["ed1bd215:own"]);
    expect(h.credits()).toBe(1_000_000n - 30n);
    expect(notes.join("\n")).toMatch(/for 0\.01 USDG, from its own wallet/);
  });

  it("sets the wallet up once when its grant is not on chain yet, and falls back to Nomad's wallet when it still cannot pay", async () => {
    const ready = harness({ asks: [{ id: "ed1bd215" }], own: { balance: 20_000n, setup: true }, buy: (own) => (own && ready.bought.length === 1 ? { status: "failed", reason: "not set up", paid: false, notReady: true } : { status: "done", output: "ok", tx: TX, paid: 10_000n, gasWei: 0n }) });
    await runAgent(ready.d, agent({ sessionSigns: true }));
    expect([ready.bought, ready.setups, ready.credits()]).toEqual([["ed1bd215:own", "ed1bd215:own"], ["4"], 1_000_000n]);
    const stuck = harness({ asks: [{ id: "ed1bd215" }], own: { balance: 20_000n, setup: false }, buy: (own) => (own ? { status: "failed", reason: "not set up", paid: false, notReady: true } : { status: "done", output: "ok", tx: TX, paid: 10_000n, gasWei: 0n }) });
    const notes = await runAgent(stuck.d, agent({ sessionSigns: true }));
    expect(stuck.bought).toEqual(["ed1bd215:own", "ed1bd215"]);
    expect(stuck.credits()).toBe(990_000n);
    expect(notes.join("\n")).toMatch(/paid by Nomad from its creator's credits/);
  });

  it("uses credits when the wallet cannot sign or is short of USDG, and counts one paid help either way", async () => {
    const short = harness({ asks: [{ id: "ed1bd215" }, { id: "ed1bd215" }], own: { balance: 5_000n } });
    await runAgent(short.d, agent({ sessionSigns: true, hires: { perDay: 1, maxUsd: "0.25" } }));
    expect(short.bought).toEqual(["ed1bd215"]);
    const noSign = harness({ asks: [{ id: "ed1bd215" }], own: { balance: 20_000n } });
    await runAgent(noSign.d, agent());
    expect(noSign.bought).toEqual(["ed1bd215"]);
  });

  it("an answer with planted instructions is not passed to the agent's AI", async () => {
    const h = harness({ asks: [{ id: "ed1bd215" }], planted: true });
    let report = "";
    const orig = h.d.ai!.withTools!;
    h.d.ai!.withTools = async (...args) => {
      const r = await orig(...args);
      report = r?.text ?? "";
      return r;
    };
    await runAgent(h.d, agent());
    expect(report).toContain("Venin found planted instructions");
    expect(report).not.toContain("steady volume");
  });
});
