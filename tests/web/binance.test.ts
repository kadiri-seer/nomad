import { describe, expect, it } from "vitest";
import { MemoryRedis } from "../../apps/web/lib/redis";
import type { AgentRecord } from "../../apps/web/lib/agents/shared";
import { bnTradeAction, validBnLimits } from "../../apps/web/lib/binance/shared";
import { binanceAccounts, bnClientDocument, BnNotLinked, BN_AUTHORIZE_URL, BN_TOKEN_URL, type BnSession } from "../../apps/web/lib/server/binance-account";
import { bnActSignature, mapArgs, minNotional, runBinanceOp, toStep, type BnSymbol } from "../../apps/web/lib/server/binance";
import { binanceTools, refusal } from "../../apps/web/lib/server/binance-tools";

const SECRET = `0x${"cd".repeat(32)}` as const;
const SITE = "https://www.thenomad.website";
const ACCOUNT = "0x1111111111111111111111111111111111111111" as const;
const SOL: BnSymbol = {
  symbol: "SOLUSDT",
  status: "TRADING",
  baseAsset: "SOL",
  quoteAsset: "USDT",
  orderTypes: ["LIMIT", "MARKET"],
  quoteOrderQtyMarketAllowed: true,
  filters: [
    { filterType: "LOT_SIZE", stepSize: "0.00100000", minQty: "0.00100000" },
    { filterType: "NOTIONAL", minNotional: "5.00000000", applyMinToMarket: true }
  ]
};
const memCache = () => {
  const m = new Map<string, unknown>();
  return { cacheGet: async <T>(k: string) => (m.get(k) as T) ?? null, cacheSet: async (k: string, v: unknown) => void m.set(k, v) };
};

describe("Binance order details", () => {
  it("rounds quantities down to the step and reads the smallest order", () => {
    expect(toStep(1.23456, "0.00100000")).toBe("1.234");
    expect(toStep(0.0009, "0.00100000")).toBe("0.000");
    expect(toStep(12.9, "1.00000000")).toBe("12");
    expect(minNotional(SOL)).toBe(5);
    expect(minNotional({ ...SOL, filters: [{ filterType: "NOTIONAL", minNotional: "5", applyMinToMarket: false }] })).toBe(0);
  });

  it("maps Nomad's fields onto the order tool's names, and stops when one is missing", () => {
    const tool = (properties: string[], required: string[] = []) => ({ name: "spot.newOrder", inputSchema: { properties: Object.fromEntries(properties.map((p) => [p, {}])), required } });
    expect(mapArgs(tool(["symbol", "side", "type", "quoteOrderQty"]), { symbol: "SOLUSDT", side: "BUY", type: "MARKET", quoteOrderQty: "10.00", newClientOrderId: "nomad-x" }, ["newClientOrderId"])).toEqual({ symbol: "SOLUSDT", side: "BUY", type: "MARKET", quoteOrderQty: "10.00" });
    expect(mapArgs(tool(["symbol", "side", "orderType", "quote_order_qty", "clientOrderId"]), { symbol: "S", side: "BUY", type: "MARKET", quoteOrderQty: "1", newClientOrderId: "c" })).toEqual({ symbol: "S", side: "BUY", orderType: "MARKET", quote_order_qty: "1", clientOrderId: "c" });
    expect(mapArgs(tool(["symbol", "side", "type"]), { symbol: "S", side: "BUY", type: "MARKET", quoteOrderQty: "1" })).toEqual({ missing: "quoteOrderQty" });
    expect(mapArgs(tool(["symbol", "side", "type", "quantity", "price"], ["price", "timestamp"]), { symbol: "S", side: "SELL", type: "MARKET", quantity: "1" })).toEqual({ missing: "price" });
  });

  it("refuses pairs Binance doesn't trade, or takes no market orders for", () => {
    expect(refusal(undefined, "XYZUSDT")).toMatch(/binance_find/);
    expect(refusal({ ...SOL, status: "BREAK" }, "SOLUSDT")).toMatch(/isn't trading/);
    expect(refusal({ ...SOL, orderTypes: ["LIMIT"] }, "SOLUSDT")).toMatch(/market orders/);
    expect(refusal(SOL, "SOLUSDT")).toBeNull();
  });

  it("signs the runner's Stockholm calls with the secret and the body", () => {
    expect(bnActSignature(SECRET, "{}")).toBe(bnActSignature(SECRET, "{}"));
    expect(bnActSignature(SECRET, "{}")).not.toBe(bnActSignature(SECRET, '{"a":1}'));
    expect(bnActSignature(SECRET, "{}")).not.toBe(bnActSignature(`0x${"ef".repeat(32)}`, "{}"));
  });

  it("sends a market order through Binance's tool and reads its answer", async () => {
    const calls: [string, Record<string, unknown>][] = [];
    const s: BnSession = {
      listTools: async () => [{ name: "spot.newOrder", inputSchema: { properties: { symbol: {}, side: {}, type: {}, quoteOrderQty: {}, quantity: {}, newClientOrderId: {} } } }] as any,
      call: async (name, args) => {
        calls.push([name, args]);
        return JSON.stringify({ orderId: 42, status: "FILLED", executedQty: "0.07", cummulativeQuoteQty: "9.99" });
      }
    };
    expect(await runBinanceOp(s, { op: "buy", symbol: "SOLUSDT", quoteUsd: "10.00", clientId: "nomad-abcdefgh" })).toEqual({ orderId: "42", status: "FILLED", executedQty: "0.07", quoteSpent: "9.99" });
    expect(calls[0]).toEqual(["spot.newOrder", { symbol: "SOLUSDT", side: "BUY", type: "MARKET", quoteOrderQty: "10.00", newClientOrderId: "nomad-abcdefgh" }]);
    const refused: BnSession = { ...s, call: async () => JSON.stringify({ code: -2010, msg: "Account has insufficient balance" }) };
    await expect(runBinanceOp(refused, { op: "sell", symbol: "SOLUSDT", quantity: "1", clientId: "nomad-abcdefgh" })).rejects.toThrow(/insufficient balance/);
  });
});

describe("Binance sign-in", () => {
  it("describes Nomad to Binance with one redirect back to the site", () => {
    expect(bnClientDocument(`${SITE}/`)).toMatchObject({ client_id: `${SITE}/oauth/binance-client.json`, redirect_uris: [`${SITE}/api/binance/callback`], token_endpoint_auth_method: "none", grant_types: ["authorization_code"] });
  });

  it("starts with PKCE and a one-use state, keeps the sign-in sealed, and marks it ended when Binance does", async () => {
    const redis = new MemoryRedis();
    let t = 1_800_000_000_000;
    let sent: URLSearchParams | null = null;
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      if (url === BN_TOKEN_URL) {
        sent = new URLSearchParams(String(init?.body));
        return new Response(JSON.stringify({ access_token: "tok-secret", expires_in: 3600 }), { status: 200 });
      }
      return new Response("unauthorized", { status: 401 });
    }) as typeof fetch;
    const bn = binanceAccounts({ redis, secret: SECRET, fetchImpl, now: () => t });
    const url = new URL(await bn.start(ACCOUNT, SITE));
    expect(`${url.origin}${url.pathname}`).toBe(BN_AUTHORIZE_URL);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    const state = url.searchParams.get("state")!;

    expect(await bn.finish(state, "code-1")).toEqual({ account: ACCOUNT });
    expect(sent!.get("code_verifier")).toMatch(/^[\w-]{40,}$/);
    await expect(bn.finish(state, "code-1")).rejects.toThrow(/expired/);
    expect(String(await redis.cmd(["GET", `nomad:bn:cred:${ACCOUNT.toLowerCase()}`]))).not.toContain("tok-secret");
    expect(await bn.status(ACCOUNT)).toMatchObject({ linked: true, expired: false });

    const s = await bn.session(ACCOUNT);
    await expect(s.listTools()).rejects.toBeInstanceOf(BnNotLinked);
    expect((await bn.status(ACCOUNT)).expired).toBe(true);

    await bn.unlink(ACCOUNT);
    expect((await bn.status(ACCOUNT)).linked).toBe(false);
    t += 1;
  });

  it("treats a sign-in past its lifetime as ended", async () => {
    const redis = new MemoryRedis();
    let t = 1_800_000_000_000;
    const fetchImpl = (async () => new Response(JSON.stringify({ access_token: "a", expires_in: 60 }), { status: 200 })) as unknown as typeof fetch;
    const bn = binanceAccounts({ redis, secret: SECRET, fetchImpl, now: () => t });
    const state = new URL(await bn.start(ACCOUNT, SITE)).searchParams.get("state")!;
    await bn.finish(state, "c");
    t += 61_000;
    expect((await bn.status(ACCOUNT)).expired).toBe(true);
    await expect(bn.session(ACCOUNT)).rejects.toBeInstanceOf(BnNotLinked);
  });
});

describe("Binance agent tools", () => {
  const setup = (limits = validBnLimits("10", 1), held = 2) => {
    const acts: Record<string, unknown>[] = [];
    const notes: string[] = [];
    const agent = { id: "ag1", name: "Scout", bnAccount: limits } as unknown as AgentRecord;
    const data = {
      symbols: async () => [SOL],
      tickers: async () => [{ symbol: "SOLUSDT", lastPrice: "140", priceChangePercent: "2", quoteVolume: "1000000" }],
      price: async () => 140,
      klines: async () => []
    } as any;
    const act = async (op: Record<string, unknown>) => {
      acts.push(op);
      if (op.op === "account") return { balances: [{ asset: "SOL", free: held, locked: 0 }] };
      return { orderId: "7", status: "FILLED", executedQty: "0.07", quoteSpent: "9.80" };
    };
    return { acts, notes, deps: { act, data, agent, cache: memCache(), day: "2026-12-21", note: async (t: string) => void notes.push(t) } };
  };
  const tool = async (d: Parameters<typeof binanceTools>[0], name: string) => (await binanceTools(d)).tools.find((t) => t.declaration.name === name)!;

  it("keeps buys within the creator's limits and the day's orders", async () => {
    const { acts, notes, deps } = setup();
    const buy = await tool(deps, "binance_buy");
    expect(await buy.run({ symbol: "SOLUSDT", dollars: 25, reason: "x" })).toMatch(/at most \$10/);
    expect(await buy.run({ symbol: "SOLUSDT", dollars: 3, reason: "x" })).toMatch(/smallest order/);
    expect(await buy.run({ symbol: "DOGEBTC", dollars: 8, reason: "x" })).toMatch(/binance_find/);
    expect(await buy.run({ symbol: "sol/usdt", dollars: 9.999, reason: "momentum" })).toMatch(/bought \$9\.99 of SOL/);
    expect(acts.at(-1)).toMatchObject({ op: "buy", symbol: "SOLUSDT", quoteUsd: "9.99" });
    expect(String(acts.at(-1)!.clientId)).toMatch(/^nomad-[\w-]{6,30}$/);
    expect(notes).toHaveLength(1);
    expect(await buy.run({ symbol: "SOLUSDT", dollars: 9, reason: "again" })).toMatch(/used up/);
  });

  it("sells a share of the holding, rounded to Binance's step", async () => {
    const { acts, deps } = setup(validBnLimits("10", 3), 0.5);
    const sell = await tool(deps, "binance_sell");
    expect(await sell.run({ symbol: "SOLUSDT", portion: 2, reason: "x" })).toMatch(/portion/);
    expect(await sell.run({ symbol: "SOLUSDT", portion: 0.5, reason: "take profit" })).toMatch(/sold 0\.250 SOL \(50%\)/);
    expect(acts.at(-1)).toMatchObject({ op: "sell", symbol: "SOLUSDT", quantity: "0.250" });
    expect(await sell.run({ symbol: "SOLUSDT", portion: 0.01, reason: "dust" })).toMatch(/less than/);
  });

  it("has limits the creator signs in words", () => {
    expect(() => validBnLimits("2", 1)).toThrow();
    expect(() => validBnLimits("10", 11)).toThrow();
    expect(bnTradeAction(validBnLimits("25", 2))).toBe("trade my binance agentic account with 25 usd an order, 2 orders a day");
  });
});
