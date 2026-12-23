import { describe, expect, it } from "vitest";
import { MemoryRedis } from "../../apps/web/lib/redis";
import type { AgentRecord } from "../../apps/web/lib/agents/shared";
import { pbTradeAction, validPbLimits, type PbLimits } from "../../apps/web/lib/public-com/shared";
import { pbClientDocument, PbNotLinked, PB_AUTHORIZE_URL, PB_TOKEN_URL, publicAccounts, type PbSession } from "../../apps/web/lib/server/public-account";
import { argsFor, heldIn, publicTools } from "../../apps/web/lib/server/public-tools";
import type { McpTool } from "../../apps/web/lib/server/mcp";

const SECRET = `0x${"cd".repeat(32)}` as const;
const SITE = "https://www.thenomad.website";
const ACCOUNT = "0x3333333333333333333333333333333333333333" as const;
const memCache = () => {
  const m = new Map<string, unknown>();
  return { cacheGet: async <T>(k: string) => (m.get(k) as T) ?? null, cacheSet: async (k: string, v: unknown) => void m.set(k, v) };
};
const obj = (props: Record<string, unknown>, required: string[] = []) => ({ type: "object", properties: props, required });
const S = { type: "string" };
const ORDER = obj({ symbol: S, instrument_type: { type: "string", enum: ["EQUITY", "OPTION", "CRYPTO"] }, order_side: { type: "string", enum: ["BUY", "SELL"] }, order_type: { type: "string", enum: ["MARKET", "LIMIT", "STOP", "STOP_LIMIT"] }, time_in_force: { type: "string", enum: ["DAY", "GTD"] }, quantity: S, amount: S, limit_price: S, stop_price: S, open_close_indicator: { type: "string", enum: ["OPEN", "CLOSE"] }, account_id: S }, ["symbol", "instrument_type", "order_side", "order_type"]);
const SPREAD = obj({ sell_contract_osi: S, buy_contract_osi: S, quantity: { type: "integer" }, limit_price: { type: "number" }, time_in_force: S }, ["sell_contract_osi", "buy_contract_osi", "quantity", "limit_price"]);
const EVENT = obj({ contract_symbol: S, quantity: { type: "integer" }, limit_price: { type: "number" }, event_symbol: S }, ["contract_symbol"]);

// Public's tools as its open-source server lists them (a selection), with the read-only ones marked.
const PB_TOOLS: McpTool[] = [
  ...["check_setup", "get_accounts", "get_portfolio", "get_orders", "get_history", "get_option_chain", "get_event_summary", "get_event_details", "wait_for_settlement", "get_tax_lots_csv"].map((name) => ({ name, inputSchema: obj({}), annotations: { readOnlyHint: true } })),
  { name: "get_quotes", inputSchema: obj({ symbols: { type: "array", items: S }, instrument_type: S }, ["symbols"]), annotations: { readOnlyHint: true } },
  { name: "preflight_order", inputSchema: ORDER, annotations: { readOnlyHint: true } },
  { name: "preflight_call_debit_spread", inputSchema: SPREAD, annotations: { readOnlyHint: true } },
  { name: "preflight_buy_event_contract", inputSchema: EVENT, annotations: { readOnlyHint: true } },
  { name: "place_order", inputSchema: ORDER },
  { name: "place_call_debit_spread", inputSchema: SPREAD },
  { name: "place_put_credit_spread", inputSchema: SPREAD },
  { name: "place_short_order", inputSchema: obj({ symbol: S, quantity: S }) },
  { name: "flatten_and_go_short", inputSchema: obj({ symbol: S }) },
  { name: "buy_event_contract", inputSchema: EVENT },
  { name: "cancel_order", inputSchema: obj({ order_id: S }) }
];

describe("Public agent tools", () => {
  const setup = (limits: PbLimits, o: { price?: number; held?: number; preflight?: string } = {}) => {
    const calls: [string, Record<string, unknown>][] = [];
    const notes: string[] = [];
    const session: PbSession = {
      listTools: async () => PB_TOOLS,
      call: async (name, args) => {
        calls.push([name, args]);
        if (name === "get_quotes") return JSON.stringify({ quotes: [{ instrument: { symbol: "AAPL" }, last: String(o.price ?? 200) }] });
        if (name === "get_portfolio") return JSON.stringify({ positions: [{ instrument: { symbol: "AAPL", type: "EQUITY" }, quantity: String(o.held ?? 3) }] });
        if (name.startsWith("preflight")) return o.preflight ?? JSON.stringify({ estimatedCost: "1.00" });
        return JSON.stringify({ orderId: "ord-1" });
      }
    };
    const agent = { id: "ag1", name: "Scout", pbAccount: limits } as unknown as AgentRecord;
    return { calls, notes, deps: { session, agent, cache: memCache(), day: "2026-12-23", note: async (t: string) => void notes.push(t) } };
  };
  const tool = async (d: Parameters<typeof publicTools>[0], name: string) => (await publicTools(d)).tools.find((t) => t.declaration.name === name);

  it("offers Public's read-only tools and only Nomad's own order tools, for the allowed markets", async () => {
    const { deps } = setup(validPbLimits("100", 2, ["stocks"]));
    const names = (await publicTools(deps)).tools.map((t) => t.declaration.name);
    expect(names).toEqual(expect.arrayContaining(["public_get_portfolio", "public_get_quotes", "public_get_option_chain", "public_buy", "public_sell"]));
    for (const n of ["public_place_order", "public_place_short_order", "public_flatten_and_go_short", "public_wait_for_settlement", "public_preflight_order", "public_get_tax_lots_csv", "public_option_spread", "public_buy_event"]) expect(names).not.toContain(n);
  });

  it("buys within the limits, after Public's preflight, and counts the day's orders", async () => {
    const { calls, notes, deps } = setup(validPbLimits("100", 1, ["stocks", "crypto"]));
    const buy = (await tool(deps, "public_buy"))!;
    expect(await buy.run({ market: "options", symbol: "AAPL", quantity: 1, order_type: "market", reason: "x" })).toMatch(/allows stocks, crypto/);
    expect(await buy.run({ market: "stocks", symbol: "AAPL", quantity: 1, order_type: "market", reason: "x" })).toMatch(/over the \$100/);
    expect(await buy.run({ market: "stocks", symbol: "AAPL", dollars: 50, order_type: "limit", limit_price: 190, reason: "x" })).toMatch(/Dollar orders/);
    expect(await buy.run({ market: "stocks", symbol: "aapl", dollars: 50.009, order_type: "market", reason: "quality" })).toMatch(/bought \$50\.00 of AAPL/);
    expect(calls.map((c) => c[0])).toEqual(["get_quotes", "preflight_order", "place_order"]);
    expect(calls.at(-1)![1]).toEqual({ symbol: "AAPL", instrument_type: "EQUITY", order_side: "BUY", order_type: "MARKET", time_in_force: "DAY", amount: "50.00" });
    expect(notes).toHaveLength(1);
    expect(await buy.run({ market: "crypto", symbol: "BTC", dollars: 10, order_type: "market", reason: "x" })).toMatch(/used up/);
  });

  it("stops when Public's preflight refuses", async () => {
    const { calls, deps } = setup(validPbLimits("100", 3, ["stocks"]), { preflight: JSON.stringify({ error: "Insufficient buying power" }) });
    const buy = (await tool(deps, "public_buy"))!;
    expect(await buy.run({ market: "stocks", symbol: "AAPL", dollars: 20, order_type: "market", reason: "x" })).toMatch(/preflight refused it.*Insufficient/);
    expect(calls.some((c) => c[0] === "place_order")).toBe(false);
  });

  it("never sells more than the account holds, and sells options only to close", async () => {
    const { calls, deps } = setup(validPbLimits("1000", 5, ["stocks", "options"]), { held: 3, price: 2 });
    const sell = (await tool(deps, "public_sell"))!;
    expect(await sell.run({ market: "stocks", symbol: "AAPL", quantity: 5, order_type: "market", reason: "x" })).toMatch(/holds 3 AAPL, less than 5/);
    // A quote for another symbol is never used as TSLA's price.
    expect(await sell.run({ market: "stocks", symbol: "TSLA", quantity: 1, order_type: "market", reason: "x" })).toMatch(/couldn't get a price for TSLA/);
    expect(await sell.run({ market: "stocks", symbol: "TSLA", quantity: 1, order_type: "limit", limit_price: 300, reason: "x" })).toMatch(/couldn't confirm/);
    expect(await sell.run({ market: "stocks", symbol: "AAPL", quantity: 3, order_type: "limit", limit_price: 210, reason: "target hit" })).toMatch(/sold 3 AAPL/);
    expect(calls.at(-1)![1]).toMatchObject({ order_side: "SELL", quantity: "3", limit_price: "210", order_type: "LIMIT" });
    const buy = (await tool(deps, "public_buy"))!;
    expect(await buy.run({ market: "options", symbol: "AAPL260116C00200000", quantity: 2, order_type: "limit", limit_price: 1.5, reason: "earnings" })).toMatch(/bought 2 option contracts/);
    expect(calls.at(-1)![1]).toMatchObject({ instrument_type: "OPTION", open_close_indicator: "OPEN", quantity: "2" });
    expect(await buy.run({ market: "options", symbol: "AAPL", quantity: 1, order_type: "market", reason: "x" })).toMatch(/OCC symbol/);
  });

  it("opens debit spreads and buys prediction market contracts within the limits", async () => {
    const { calls, deps } = setup(validPbLimits("200", 5, ["options", "events"]));
    const spread = (await tool(deps, "public_option_spread"))!;
    expect(await spread.run({ kind: "call_credit", buy_contract_osi: "A", sell_contract_osi: "B", quantity: 1, limit_price: 1, reason: "x" })).toMatch(/call_debit or put_debit/);
    expect(await spread.run({ kind: "call_debit", buy_contract_osi: "AAPL260116C00200000", sell_contract_osi: "AAPL260116C00210000", quantity: 3, limit_price: 1, reason: "x" })).toMatch(/over the \$200/);
    expect(await spread.run({ kind: "call_debit", buy_contract_osi: "AAPL260116C00200000", sell_contract_osi: "AAPL260116C00210000", quantity: 1, limit_price: 1.2, reason: "x" })).toMatch(/opened 1 call debit spread/);
    expect(calls.at(-1)).toEqual(["place_call_debit_spread", { buy_contract_osi: "AAPL260116C00200000", sell_contract_osi: "AAPL260116C00210000", quantity: 1, limit_price: 1.2, time_in_force: "DAY" }]);
    const event = (await tool(deps, "public_buy_event"))!;
    expect(await event.run({ contract_symbol: "FED-25BP", quantity: 10, limit_price: 1.2, reason: "x" })).toMatch(/between 0\.01 and 0\.99/);
    expect(await event.run({ contract_symbol: "FED-25BP", quantity: 50, limit_price: 0.4, reason: "rates" })).toMatch(/bought 50 prediction market contracts FED-25BP at \$0\.4/);
    expect(calls.at(-1)).toEqual(["buy_event_contract", { contract_symbol: "FED-25BP", quantity: 50, limit_price: 0.4 }]);
  });

  it("fits values to each input and reads holdings from Public's answers", () => {
    expect(argsFor({ name: "x", inputSchema: obj({ symbols: { type: "array" }, side: { type: "string", enum: ["buy", "sell"] }, n: { type: "number" } }) }, { symbols: { v: "AAPL" }, side: { v: "BUY" }, n: { v: "2", kind: "number" }, missing: { v: "x" } })).toEqual({ symbols: ["AAPL"], side: "buy", n: 2 });
    expect(heldIn(JSON.stringify({ positions: [{ instrument: { symbol: "BTC" }, quantity: "0.5" }] }), "BTC-USD")).toBe(0.5);
    expect(heldIn("not json", "AAPL")).toBeNull();
  });

  it("has limits the creator signs in words", () => {
    expect(() => validPbLimits("10", 1, [])).toThrow(/at least one market/);
    expect(() => validPbLimits("10", 1, ["stocks", "margin"])).toThrow();
    expect(() => validPbLimits("0.5", 1, ["stocks"])).toThrow();
    expect(pbTradeAction(validPbLimits("75", 3, ["events", "stocks"]))).toBe("trade my public account with 75 usd an order, 3 orders a day, in stocks, events");
  });
});

describe("Public sign-in", () => {
  const pb = (refreshStatus = 200) => {
    const redis = new MemoryRedis();
    let t = 1_800_000_000_000;
    const seen: { url: string; body: string }[] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      seen.push({ url, body: String(init?.body ?? "") });
      if (url === PB_TOKEN_URL) {
        const p = new URLSearchParams(String(init?.body));
        if (p.get("grant_type") === "refresh_token") return new Response(JSON.stringify(refreshStatus === 200 ? { access_token: "access-2", expires_in: 3600 } : { error: "invalid_grant" }), { status: refreshStatus });
        return new Response(JSON.stringify({ access_token: "access-secret", refresh_token: "refresh-secret", expires_in: 600 }), { status: 200 });
      }
      return new Response("unauthorized", { status: 401 });
    }) as typeof fetch;
    return { redis, seen, now: { set: (n: number) => (t = n), get: () => t }, accounts: publicAccounts({ redis, secret: SECRET, fetchImpl, now: () => t }) };
  };

  it("describes Nomad to Public and asks only to read and trade", async () => {
    expect(pbClientDocument(`${SITE}/`)).toMatchObject({ client_id: `${SITE}/oauth/public-client.json`, redirect_uris: [`${SITE}/api/public-com/callback`], token_endpoint_auth_method: "none" });
    const x = pb();
    const url = new URL(await x.accounts.start(ACCOUNT, SITE));
    expect(`${url.origin}${url.pathname}`).toBe(PB_AUTHORIZE_URL);
    expect(url.searchParams.get("scope")).toBe("openid offline_access trading.read trading.write marketdata");
    expect(url.searchParams.get("scope")).not.toMatch(/deposit|withdraw|transfer|payment/);
    expect(url.searchParams.get("client_id")).toBe(`${SITE}/oauth/public-client.json`);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
  });

  it("finishes once, keeps the sign-in sealed, renews it, and asks again when Public refuses", async () => {
    const x = pb();
    const state = new URL(await x.accounts.start(ACCOUNT, SITE)).searchParams.get("state")!;
    expect(await x.accounts.finish(state, "code")).toEqual({ account: ACCOUNT });
    await expect(x.accounts.finish(state, "code")).rejects.toThrow(/expired/);
    expect(String(await x.redis.cmd(["GET", `nomad:pb:cred:${ACCOUNT.toLowerCase()}`]))).not.toContain("secret");
    x.now.set(x.now.get() + 11 * 60_000);
    const s = await x.accounts.session(ACCOUNT);
    expect(new URLSearchParams(x.seen.at(-1)!.body).get("refresh_token")).toBe("refresh-secret");
    await expect(s.listTools()).rejects.toBeInstanceOf(PbNotLinked);
    expect((await x.accounts.status(ACCOUNT)).expired).toBe(true);

    const y = pb(400);
    const s2 = new URL(await y.accounts.start(ACCOUNT, SITE)).searchParams.get("state")!;
    await y.accounts.finish(s2, "c");
    y.now.set(y.now.get() + 11 * 60_000);
    await expect(y.accounts.session(ACCOUNT)).rejects.toBeInstanceOf(PbNotLinked);
    await y.accounts.unlink(ACCOUNT);
    expect((await y.accounts.status(ACCOUNT)).linked).toBe(false);
    expect(y.seen.filter((r) => r.url.endsWith("/revoke")).length).toBe(2);
  });
});
