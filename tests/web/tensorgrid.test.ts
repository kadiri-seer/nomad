import { describe, expect, it } from "vitest";
import { getAddress, recoverTypedDataAddress, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { USDG } from "../../apps/web/lib/accounts/chain";
import type { AgentRecord } from "../../apps/web/lib/agents/shared";
import { agentStore } from "../../apps/web/lib/server/agents-store";
import { runAgent, type RunnerDeps } from "../../apps/web/lib/server/runner";
import type { PayWallet, SignedAuthorization } from "../../apps/web/lib/server/stoa-services";
import { checkQuote, outputText, readModel, tensorgrid, type TgModel, type TgRunResult } from "../../apps/web/lib/server/tensorgrid";
import { TENSORGRID_PAY_TO, receiptCheckUrl } from "../../apps/web/lib/tensorgrid/shared";
import { MemoryRedis } from "../../apps/web/lib/redis";

const NOW = 1_800_000_000_000;
const SEC = Math.floor(NOW / 1000);
const key = privateKeyToAccount(`0x${"66".repeat(32)}`);
const wallet: PayWallet = { address: key.address, signTypedData: (td) => key.signTypedData(td) };
const NONCE = `0x${"3c".repeat(32)}` as Hex;
const PAY_TX = `0x${"96".repeat(32)}` as Hex;
const LEAF = `0x${"91".repeat(32)}` as Hex;

/** TensorGrid's catalog entry for flux-schnell and market-scan, as its API describes them (Dec 16, 2026). */
const FLUX = { id: "flux-schnell", name: "FLUX.1 [schnell]", category: "image", summary: "Fast image generation", output: { type: "image" }, inputs: [{ name: "prompt", type: "text", required: true }], pricing: { unit_price_usdc: "0.0033", billed_on: "output" } };
const SCAN = { id: "market-scan", name: "Market scan", category: "market-data", summary: "Every tracked market at the latest hourly close", output: { type: "text" }, inputs: [], pricing: { unit_price_usdc: "0.02", billed_on: "output" } };

/** A 402 quote bound to `payer`, as TensorGrid answered on Dec 16, 2026. */
const quote = (o: { payer?: Address; payTo?: Address; value?: string; validBefore?: number; asset?: Address; to?: Address } = {}) => ({
  x402Version: 1,
  error: "X-PAYMENT header is required",
  accepts: [
    {
      scheme: "exact",
      network: "eip155:4663",
      maxAmountRequired: o.value ?? "3300",
      asset: o.asset ?? USDG,
      payTo: o.payTo ?? TENSORGRID_PAY_TO,
      extra: {
        quote_id: "q_1",
        quote_token: "qt_abc",
        typed_data: {
          domain: { name: "Global Dollar", version: "1", chainId: 4663, verifyingContract: USDG },
          types: { EIP712Domain: [], TransferWithAuthorization: [] },
          primaryType: "TransferWithAuthorization",
          message: { from: o.payer ?? key.address, to: o.to ?? o.payTo ?? TENSORGRID_PAY_TO, value: o.value ?? "3300", validAfter: "0", validBefore: String(o.validBefore ?? SEC + 600), nonce: NONCE }
        }
      }
    }
  ]
});

function fakeTensorGrid(o: { quote?: Record<string, unknown>; paid?: (n: number) => Response } = {}) {
  const seen: { url: string; method: string; payment: string | null; idem: string | null; auth: string | null; body: string | null }[] = [];
  let paidCalls = 0;
  const fetchImpl = (async (input: string | URL, init: RequestInit = {}) => {
    const url = String(input);
    const h = new Headers(init.headers);
    seen.push({ url, method: init.method ?? "GET", payment: h.get("x-payment"), idem: h.get("idempotency-key"), auth: h.get("authorization"), body: typeof init.body === "string" ? init.body : null });
    if (url === "https://api.tensorgrid.run/api/v1/models") return Response.json({ models: [FLUX, { ...FLUX, id: "veo", category: "video" }, { ...FLUX, id: "open-x", category: "open" }] });
    if (url === "https://api.tensorgrid.run/api/v1/models?category=market-data") return Response.json({ models: [SCAN] });
    if (url === "https://api.tensorgrid.run/api/v1/auth/nonce") return Response.json({ nonce: "n1", message: "Sign in to TensorGrid" });
    if (url === "https://api.tensorgrid.run/api/v1/auth/verify") return Response.json({ token: "tgs_secret" });
    if (url.startsWith("https://api.tensorgrid.run/api/v1/contract-check/")) return Response.json({ status: "no_exploit_found", found: false, summary: "No way to take its ETH or roles was found.", contract_name: "Token", cached: false });
    if (url === "https://api.tensorgrid.run/api/v1/x402/flux-schnell") {
      if (!h.get("x-payment")) return Response.json(o.quote ?? quote(), { status: 402 });
      if (o.paid) return o.paid(paidCalls++);
      const settled = Buffer.from(JSON.stringify({ success: true, network: "eip155:4663", transaction: PAY_TX, payer: key.address })).toString("base64");
      return Response.json({ job_id: "job_8sM8", status: "completed", output: { type: "image", images: [{ url: "https://cdn.tensorgrid.run/a.png" }] }, receipt: { leaf: LEAF } }, { headers: { "x-payment-response": settled } });
    }
    return new Response("no", { status: 404 });
  }) as typeof fetch;
  return { fetchImpl, seen };
}

function client(o: Parameters<typeof fakeTensorGrid>[0] & { check?: boolean } = {}) {
  const f = fakeTensorGrid(o);
  const checked: SignedAuthorization[] = [];
  const tg = tensorgrid({
    fetch: f.fetchImpl,
    now: () => NOW,
    check: async (a) => (checked.push(a), o.check ?? true),
    account: { address: key.address, signMessage: (a) => key.signMessage(a) }
  });
  return { tg, checked, seen: f.seen };
}
const model = (): TgModel => readModel(FLUX)!;

describe("TensorGrid: its catalog", () => {
  it("lists text, image and market data jobs with a fixed price, never video or the adults-only models", async () => {
    const { tg } = client();
    const ids = (await tg.models()).map((m) => m.id);
    expect(ids).toEqual(["flux-schnell", "market-scan"]);
    expect(model()).toMatchObject({ price: 3300n, inputs: [{ name: "prompt", required: true }] });
    expect(readModel({ ...FLUX, pricing: { unit_price_usdc: "0.5", billed_on: "usage" } })).toBeNull();
  });
});

describe("TensorGrid: checking a quote before signing", () => {
  it("accepts TensorGrid's own quote for this wallet", () => {
    const c = checkQuote(quote(), key.address, 10_000n, SEC);
    expect(c).toMatchObject({ quoteToken: "qt_abc", message: { from: getAddress(key.address), to: TENSORGRID_PAY_TO, value: 3300n, nonce: NONCE } });
  });
  it("refuses another payee, another payer, a price over the limit, another token or a long-lived authorization", () => {
    const other = getAddress("0x2222222222222222222222222222222222222222");
    expect(checkQuote(quote({ payTo: other }), key.address, 10_000n, SEC)).toHaveProperty("refused");
    expect(checkQuote(quote({ to: other }), key.address, 10_000n, SEC)).toHaveProperty("refused");
    expect(checkQuote(quote({ payer: other }), key.address, 10_000n, SEC)).toHaveProperty("refused");
    expect(checkQuote(quote({ value: "50000" }), key.address, 10_000n, SEC)).toMatchObject({ refused: expect.stringMatching(/above this agent's limit/) });
    expect(checkQuote(quote({ asset: other }), key.address, 10_000n, SEC)).toHaveProperty("refused");
    expect(checkQuote(quote({ validBefore: SEC + 86_400 }), key.address, 10_000n, SEC)).toHaveProperty("refused");
  });
});

describe("TensorGrid: a paid run", () => {
  it("signs the checked quote from the agent's wallet, simulates it, pays once and keeps the receipt", async () => {
    const { tg, checked, seen } = client();
    const r = await tg.run(model(), { prompt: "a blue square" }, wallet, 10_000n);
    expect(r).toMatchObject({ status: "done", paid: 3300n, receipt: { jobId: "job_8sM8", model: "flux-schnell", usdg: "0.0033", leaf: LEAF, paymentTx: PAY_TX } });
    expect((r as Extract<TgRunResult, { status: "done" }>).output).toMatch(/Image: https:\/\/cdn\.tensorgrid\.run\/a\.png/);
    expect(checked).toHaveLength(1);
    const signer = await recoverTypedDataAddress({
      domain: { name: "Global Dollar", version: "1", chainId: 4663, verifyingContract: USDG },
      types: { TransferWithAuthorization: [{ name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" }, { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" }] },
      primaryType: "TransferWithAuthorization",
      message: checked[0],
      signature: checked[0].signature
    });
    expect(signer).toBe(key.address);
    const paid = seen.filter((s) => s.payment);
    expect(paid).toHaveLength(1);
    const payment = JSON.parse(Buffer.from(paid[0].payment!, "base64").toString());
    expect(payment).toMatchObject({ x402Version: 1, scheme: "exact", network: "eip155:4663", payload: { quote_token: "qt_abc", authorization: { to: TENSORGRID_PAY_TO, value: "3300" } } });
    expect(paid[0].idem).toBe("nomad-q_1");
    expect(JSON.parse(paid[0].body!)).toMatchObject({ prompt: "a blue square", payer: key.address });
  });

  it("sends nothing when the quote is wrong or the wallet's payment would not go through", async () => {
    const wrong = client({ quote: quote({ payTo: getAddress("0x2222222222222222222222222222222222222222") }) });
    expect(await wrong.tg.run(model(), { prompt: "x" }, wallet, 10_000n)).toMatchObject({ status: "failed", paid: false });
    expect(wrong.seen.some((s) => s.payment)).toBe(false);
    const short = client({ check: false });
    expect(await short.tg.run(model(), { prompt: "x" }, wallet, 10_000n)).toMatchObject({ status: "failed", paid: false, notReady: true });
    expect(short.seen.some((s) => s.payment)).toBe(false);
  });

  it("says the money went when a paid run fails, and asks again with the same key when the answer is lost", async () => {
    const settled = Buffer.from(JSON.stringify({ success: true, transaction: PAY_TX })).toString("base64");
    const failed = client({ paid: () => Response.json({ job_id: "job_x", status: "refunded_to_credits", run_failed: true }, { status: 500, headers: { "x-payment-response": settled } }) });
    expect(await failed.tg.run(model(), { prompt: "x" }, wallet, 10_000n)).toMatchObject({ status: "failed", paid: true, tx: PAY_TX, reason: expect.stringMatching(/TensorGrid credits/) });
    const lost = client({
      paid: (n) => {
        if (n === 0) throw new Error("socket hang up");
        return Response.json({ job_id: "job_y", status: "completed", output: { type: "text", text: "ok" }, receipt: { leaf: LEAF }, payment_tx: PAY_TX });
      }
    });
    expect(await lost.tg.run(model(), { prompt: "x" }, wallet, 10_000n)).toMatchObject({ status: "done", receipt: { paymentTx: PAY_TX } });
    const keys = lost.seen.filter((s) => s.payment).map((s) => s.idem);
    expect(keys).toEqual(["nomad-q_1", "nomad-q_1"]);
  });

  it("shows market data with its disclaimer", () => {
    expect(outputText({ output: { type: "text", text: "ETH z-score 1.2", disclaimer: "Hypothetical, not financial advice" } })).toBe("ETH z-score 1.2\n(Hypothetical, not financial advice)");
  });
});

describe("TensorGrid: the free contract check", () => {
  it("runs signed in as Nomad's account, and never shows the session", async () => {
    const { tg, seen } = client();
    const out = await tg.contractCheck("0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168");
    expect(out).toMatch(/no_exploit_found/);
    expect(out).toMatch(/not proof the contract is safe/);
    expect(out).not.toMatch(/tgs_/);
    expect(seen.find((s) => s.url.includes("contract-check"))!.auth).toBe("Bearer tgs_secret");
    expect(receiptCheckUrl(LEAF)).toBe(`https://api.tensorgrid.run/api/v1/receipts/verify/${LEAF}`);
  });
});

describe("TensorGrid: an agent's run", () => {
  const OWNER = getAddress("0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
  const agent = (over: Partial<AgentRecord> = {}): AgentRecord => ({
    id: "9",
    name: "Scout",
    template: "researcher",
    limits: { perTradeUsd: "0.30", tradesPerDay: 3 },
    runEveryHours: 6,
    status: "active",
    owner: OWNER,
    signer: OWNER,
    account: key.address,
    salt: "1",
    deferredAction: "0x00",
    sessionAddress: OWNER,
    sessionEntityId: 1,
    sessionDeadline: 2_000_000_000,
    sessionSigns: true,
    packageHash: "0x00",
    mintTx: "0x00",
    createdAt: 0,
    hires: { perDay: 2, maxUsd: "0.05" },
    ...over
  });
  function harness(o: { asks: Record<string, unknown>[]; balance?: bigint; run?: () => TgRunResult; checks?: number }) {
    const ran: string[] = [];
    let credits = 1_000_000n;
    const store = agentStore(new MemoryRedis());
    const d: RunnerDeps = {
      store,
      now: () => NOW,
      credits: { available: async () => credits, charge: async (_o, m) => (credits >= m ? ((credits -= m), true) : false), refund: async (_o, m) => void (credits += m) },
      balanceOf: async () => o.balance ?? 1_000_000n,
      quote: async () => {
        throw new Error("no trading here");
      },
      ownWallet: { wallet: async (a: AgentRecord) => (a.sessionSigns ? wallet : null), setup: async () => false },
      candidates: async () => [],
      sender: async () => ({ send: async () => `0x${"00".repeat(32)}` as Hex }),
      ai: {
        name: "Gemini",
        ask: async () => "nothing",
        withTools: async (_p, _s, _l, extra) => {
          const answers: string[] = [];
          const find = extra!.find((t) => t.declaration.name === "tensorgrid_find_jobs");
          if (find) answers.push(await find.run({ query: "market scan" }));
          const run = extra!.find((t) => t.declaration.name === "tensorgrid_run");
          for (const a of o.asks) answers.push(run ? await run.run(a) : "no run tool");
          const check = extra!.find((t) => t.declaration.name === "tensorgrid_contract_check")!;
          for (let i = 0; i < (o.checks ?? 0); i++) answers.push(await check.run({ address: USDG }));
          return { text: `REPORT: ${answers.join(" | ").slice(0, 6000)}`, used: [], calls: [] };
        }
      },
      idlex: null,
      tensorgrid: {
        models: async () => [model(), readModel(SCAN)!],
        contractCheck: async () => JSON.stringify({ status: "no_exploit_found" }),
        run: async (m) => (ran.push(m.id), o.run ? o.run() : { status: "done", output: "Image: https://cdn.tensorgrid.run/a.png", paid: 3300n, receipt: { jobId: "job_1", model: m.id, usdg: "0.0033", leaf: LEAF, paymentTx: PAY_TX, at: NOW } })
      },
      gasMicros: async () => 30n
    };
    return { d, ran, store, credits: () => credits };
  }

  it("pays from the agent's own wallet within paid help, never the creator's credits, and keeps the receipt", async () => {
    const h = harness({ asks: [{ id: "flux-schnell", inputs: { prompt: "a blue square", extra: "dropped" } }] });
    await h.store.save(agent());
    const notes = await runAgent(h.d, agent());
    expect(h.ran).toEqual(["flux-schnell"]);
    expect(h.credits()).toBe(1_000_000n);
    expect(notes.join("\n")).toMatch(/Paid 0\.0033 USDG from its own wallet for TensorGrid job FLUX\.1 \[schnell\], with a receipt on chain/);
    expect((await h.store.get("9"))!.tgReceipts).toEqual([{ jobId: "job_1", model: "flux-schnell", usdg: "0.0033", leaf: LEAF, paymentTx: PAY_TX, at: NOW }]);
  });

  it("does not run without paid help, a wallet that can sign, enough USDG or the job's inputs", async () => {
    const off = harness({ asks: [{ id: "flux-schnell", inputs: { prompt: "x" } }] });
    await runAgent(off.d, agent({ hires: undefined }));
    expect(off.ran).toEqual([]);
    const noSign = harness({ asks: [{ id: "flux-schnell", inputs: { prompt: "x" } }] });
    await runAgent(noSign.d, agent({ sessionSigns: false }));
    expect(noSign.ran).toEqual([]);
    const poor = harness({ asks: [{ id: "flux-schnell", inputs: { prompt: "x" } }], balance: 100n });
    await runAgent(poor.d, agent());
    expect(poor.ran).toEqual([]);
    const missing = harness({ asks: [{ id: "flux-schnell", inputs: {} }] });
    await runAgent(missing.d, agent());
    expect(missing.ran).toEqual([]);
    const day = harness({ asks: [{ id: "flux-schnell", inputs: { prompt: "x" } }, { id: "flux-schnell", inputs: { prompt: "y" } }] });
    await runAgent(day.d, agent({ hires: { perDay: 1, maxUsd: "0.05" } }));
    expect(day.ran).toHaveLength(1);
  });

  it("gives every agent the free contract check, a few a day", async () => {
    const h = harness({ asks: [], checks: 7 });
    let report = "";
    const withTools = h.d.ai!.withTools!;
    h.d.ai = { ...h.d.ai!, withTools: async (p, s, l, extra) => {
      const r = await withTools(p, s, l, extra);
      report = r!.text;
      return r;
    } };
    await runAgent(h.d, agent({ hires: undefined }));
    expect((report.match(/no_exploit_found/g) ?? []).length).toBe(5);
    expect(report).toMatch(/today's 5 contract checks are used up/);
  });
});
