import { describe, expect, it } from "vitest";
import { getAddress, recoverTypedDataAddress, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { USDG } from "../../apps/web/lib/accounts/chain";
import type { AgentRecord } from "../../apps/web/lib/agents/shared";
import { agentStore } from "../../apps/web/lib/server/agents-store";
import { runAgent, type RunnerDeps } from "../../apps/web/lib/server/runner";
import { MIN_GAS_WEI, readListing, safeEndpoint, stoaServices, type BuyResult, type StoaListing } from "../../apps/web/lib/server/stoa-services";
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

function client(o: Parameters<typeof fakeStoa>[0] & { gas?: bigint; ok?: boolean } = {}) {
  const f = fakeStoa(o);
  const submitted: unknown[][] = [];
  const s = stoaServices(payer, {
    fetchImpl: f.fetchImpl,
    now: () => 1_800_000_000_000,
    gasBalance: async () => o.gas ?? 10n ** 15n,
    submit: async (args) => (submitted.push([...args]), { tx: TX, ok: o.ok ?? true, gasWei: 50_000_000_000_000n })
  });
  return { s, f, submitted };
}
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
  function harness(o: { buy?: () => BuyResult; asks?: Record<string, unknown>[]; credits?: bigint; planted?: boolean }) {
    let credits = o.credits ?? 1_000_000n;
    const bought: string[] = [];
    const d: RunnerDeps = {
      store: agentStore(new MemoryRedis()),
      now: () => 1_800_000_000_000,
      credits: { available: async () => credits, charge: async (_o, m) => (credits >= m ? ((credits -= m), true) : false), refund: async (_o, m) => void (credits += m) },
      balanceOf: async () => 0n,
      quote: async () => {
        throw new Error("no trading here");
      },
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
        buy: async (x) => (bought.push(x.id), o.buy ? o.buy() : { status: "done", output: "Brief: steady volume.", tx: TX, paid: x.price, gasWei: 10n ** 12n })
      },
      gasMicros: async () => 30n,
      ...(o.planted ? { venin: async () => ({ planted: 1 }) } : {})
    };
    return { d, bought, credits: () => credits };
  }

  it("buys within the creator's limits, the price and the gas from credits", async () => {
    const h = harness({ asks: [{ id: "ed1bd215", query: { token: "0x14c0" } }] });
    const notes = await runAgent(h.d, agent());
    expect(h.bought).toEqual(["ed1bd215"]);
    expect(h.credits()).toBe(1_000_000n - 10_000n - 30n);
    expect(notes.join("\n")).toMatch(/Bought one call of Stoa service Stoa trade brief \(example\) for 0\.01 USDG/);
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
