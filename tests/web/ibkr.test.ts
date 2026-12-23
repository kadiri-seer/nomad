import { describe, expect, it } from "vitest";
import { MemoryRedis } from "../../apps/web/lib/redis";
import type { AgentRecord } from "../../apps/web/lib/agents/shared";
import { ibTradeAction, validIbLimits, type IbLimits } from "../../apps/web/lib/ibkr/shared";
import { ibkrAccounts, IbNotLinked, IB_AUTHORIZE_URL, IB_REGISTER_URL, IB_TOKEN_URL, type IbSession } from "../../apps/web/lib/server/ibkr-account";
import { cleanSchema, contractArgs, ibkrTools, mapOrder, orderTool, priceFor, priceIn, readTools } from "../../apps/web/lib/server/ibkr-tools";
import type { McpTool } from "../../apps/web/lib/server/mcp";

const SECRET = `0x${"ab".repeat(32)}` as const;
const SITE = "https://www.thenomad.website";
const ACCOUNT = "0x2222222222222222222222222222222222222222" as const;
const memCache = () => {
  const m = new Map<string, unknown>();
  return { cacheGet: async <T>(k: string) => (m.get(k) as T) ?? null, cacheSet: async (k: string, v: unknown) => void m.set(k, v) };
};
const props = (names: string[], extra: Record<string, unknown> = {}) => Object.fromEntries(names.map((n) => [n, { type: "string", ...((extra[n] as object) ?? {}) }]));

// IBKR's tools as Anthropic's directory lists them, plus write tools of the kind its scopes suggest.
const IB_TOOLS: McpTool[] = [
  ...["get_account_balances", "get_account_positions", "get_account_summary", "get_order_instructions", "get_orders", "get_portfolio_allocation", "get_price_history", "get_trades", "search_contracts"].map((name) => ({ name, inputSchema: { type: "object", properties: {} } })),
  { name: "get_price_snapshot", inputSchema: { type: "object", properties: { conids: { type: "array", items: { type: "string" } }, symbol: { type: "string" } } } },
  {
    name: "create_order_instruction",
    inputSchema: { type: "object", properties: { symbol: { type: "string" }, side: { type: "string", enum: ["BUY", "SELL"] }, quantity: { type: "number" }, order_type: { type: "string", enum: ["MKT", "LMT"] }, limit_price: { type: "number" }, tif: { type: "string", enum: ["DAY", "GTC"] } }, required: ["symbol", "side", "quantity", "order_type"] }
  },
  { name: "place_order", inputSchema: { type: "object", properties: { conid: { type: "integer" }, symbol: { type: "string" }, side: { type: "string", enum: ["buy", "sell"] }, quantity: { type: "number" }, orderType: { type: "string", enum: ["MARKET", "LIMIT", "STOP", "STOP_LIMIT"] }, price: { type: "number" }, auxPrice: { type: "number" } }, required: ["side", "quantity", "orderType"] } },
  { name: "cancel_order", inputSchema: { type: "object", properties: { order_id: { type: "string" } } } },
  { name: "transfer_funds", annotations: { destructiveHint: true } }
];

describe("IBKR's tools", () => {
  it("offers only the read-only ones as they are", () => {
    const names = readTools(IB_TOOLS).map((t) => t.name);
    expect(names).toContain("get_order_instructions");
    expect(names).toContain("search_contracts");
    for (const n of ["create_order_instruction", "place_order", "cancel_order", "transfer_funds"]) expect(names).not.toContain(n);
  });

  it("finds the instruction tool for suggest and the order tool for trade", () => {
    expect(orderTool(IB_TOOLS, "suggest")?.name).toBe("create_order_instruction");
    expect(orderTool(IB_TOOLS, "trade")?.name).toBe("place_order");
    expect(orderTool(IB_TOOLS.filter((t) => t.name !== "place_order"), "trade")).toBeUndefined();
  });

  it("cleans inputs down to plain JSON Schema", () => {
    const s = cleanSchema({ $schema: "x", type: "object", additionalProperties: false, properties: { q: { type: ["string", "null"], description: "d" }, n: { anyOf: [{ type: "null" }, { type: "integer" }] } }, required: ["q"] });
    expect(s).toEqual({ type: "object", properties: { q: { type: "string", description: "d" }, n: { type: "integer" } }, required: ["q"] });
  });

  it("maps an order onto each tool's own names and allowed values, and stops when it can't", () => {
    const base = { symbol: "AAPL", side: "BUY" as const, quantity: "2", limitPrice: "150", secType: "STK" as const, clientId: "nomadabc" };
    expect(mapOrder(orderTool(IB_TOOLS, "suggest")!, { ...base, orderType: "limit" })).toEqual({ symbol: "AAPL", side: "BUY", quantity: 2, order_type: "LMT", limit_price: 150, tif: "DAY" });
    expect(mapOrder(orderTool(IB_TOOLS, "trade")!, { ...base, side: "SELL", orderType: "stop_limit", stopPrice: "140" })).toEqual({ symbol: "AAPL", side: "sell", quantity: 2, orderType: "STOP_LIMIT", price: 150, auxPrice: 140 });
    expect(mapOrder(orderTool(IB_TOOLS, "suggest")!, { ...base, orderType: "stop" })).toEqual({ missing: "orderType" });
    expect(mapOrder({ name: "x", inputSchema: { properties: props(["symbol", "side", "quantity", "order_type", "account_id"]), required: ["account_id"] } }, { ...base, orderType: "market" })).toEqual({ missing: "account_id" });
  });

  it("names a contract and reads a price from IBKR's answers", () => {
    expect(contractArgs(IB_TOOLS.find((t) => t.name === "get_price_snapshot")!, "AAPL", "265598")).toEqual({ conids: ["265598"] });
    expect(contractArgs(IB_TOOLS.find((t) => t.name === "get_price_snapshot")!, "AAPL")).toEqual({ symbol: "AAPL" });
    expect(priceIn(JSON.stringify([{ conid: 265598, "31": "C189.50" }]))).toBe(189.5);
    expect(priceIn(JSON.stringify({ data: { AAPL: { bid: 10, ask: 12 } } }))).toBe(11);
    expect(priceIn("AAPL last price: 201.25 USD")).toBe(201.25);
    expect(priceIn("{}")).toBeNull();
  });
});

describe("IBKR agent tools", () => {
  const setup = (limits: IbLimits, price = 100) => {
    const calls: [string, Record<string, unknown>][] = [];
    const notes: string[] = [];
    const session: IbSession = {
      listTools: async () => IB_TOOLS,
      call: async (name, args) => {
        calls.push([name, args]);
        if (name === "get_price_snapshot") return JSON.stringify([{ last: price }]);
        return JSON.stringify({ ok: true, id: "inst-1" });
      }
    };
    const agent = { id: "ag1", name: "Scout", ibAccount: limits } as unknown as AgentRecord;
    return { calls, notes, deps: { session, agent, cache: memCache(), day: "2026-12-23", note: async (t: string) => void notes.push(t), clientId: () => "nomadtest" } };
  };
  const tool = async (d: Parameters<typeof ibkrTools>[0], name: string) => (await ibkrTools(d)).tools.find((t) => t.declaration.name === name)!;

  it("suggests within the creator's limits and the day's orders", async () => {
    const { calls, notes, deps } = setup(validIbLimits("suggest", "300", 1, false));
    const tools = (await ibkrTools(deps)).tools.map((t) => t.declaration.name);
    expect(tools).toContain("ibkr_get_account_positions");
    expect(tools).not.toContain("ibkr_place_order");
    const buy = await tool(deps, "ibkr_buy");
    expect(await buy.run({ symbol: "AAPL", quantity: 4, order_type: "market", reason: "x" })).toMatch(/over the \$300/);
    expect(await buy.run({ symbol: "AAPL", quantity: 1, order_type: "stop", stop_price: 90, reason: "x" })).toMatch(/market or limit/);
    expect(await buy.run({ symbol: "AAPL", quantity: 1.5, order_type: "market", reason: "x" })).toMatch(/whole number/);
    expect(await buy.run({ symbol: "AAPL", quantity: 1, order_type: "market", option: true, conid: "1", reason: "x" })).toMatch(/hasn't allowed options/);
    expect(await buy.run({ symbol: "aapl", quantity: 2, order_type: "market", reason: "steady earnings" })).toMatch(/saved an AI Instruction to buy 2 shares of AAPL/);
    expect(calls.at(-1)).toEqual(["create_order_instruction", { symbol: "AAPL", side: "BUY", quantity: 2, order_type: "MKT", tif: "DAY" }]);
    expect(notes).toHaveLength(1);
    expect(await buy.run({ symbol: "AAPL", quantity: 1, order_type: "market", reason: "again" })).toMatch(/used up/);
  });

  it("places orders in trade mode, prices options at 100 shares a contract", async () => {
    const { calls, deps } = setup(validIbLimits("trade", "1000", 3, true), 2.5);
    const buy = await tool(deps, "ibkr_buy");
    expect(await buy.run({ symbol: "AAPL", conid: "123456", option: true, quantity: 5, order_type: "market", reason: "x" })).toMatch(/over the \$1000/);
    expect(await buy.run({ symbol: "AAPL", conid: "123456", option: true, quantity: 2, order_type: "limit", limit_price: 2.4, reason: "hedge" })).toMatch(/placed an order to buy 2 option contracts \(conid 123456\) on AAPL/);
    expect(calls.at(-1)).toEqual(["place_order", { conid: 123456, symbol: "AAPL", side: "buy", quantity: 2, orderType: "LIMIT", price: 2.4 }]);
  });

  it("refuses to trade when IBKR shows no order tool for the sign-in", async () => {
    const { deps } = setup(validIbLimits("trade", "500", 2, false));
    deps.session.listTools = async () => IB_TOOLS.filter((t) => t.name !== "place_order");
    const buy = await tool(deps, "ibkr_buy");
    expect(await buy.run({ symbol: "AAPL", quantity: 1, order_type: "market", reason: "x" })).toMatch(/no order tool.*suggest mode/);
  });

  it("has limits the creator signs in words", () => {
    expect(() => validIbLimits("yolo", "10", 1, false)).toThrow(/suggest/);
    expect(() => validIbLimits("trade", "2", 1, false)).toThrow();
    expect(() => validIbLimits("trade", "10", 11, false)).toThrow();
    expect(ibTradeAction(validIbLimits("trade", "250", 2, true))).toBe("trade my ibkr ai partition with 250 usd an order, 2 orders a day, options allowed");
  });
});

describe("IBKR sign-in", () => {
  const ibkr = (status: { token?: number; refresh?: number } = {}) => {
    const redis = new MemoryRedis();
    let t = 1_800_000_000_000;
    const seen: { url: string; body: string }[] = [];
    let registered = 0;
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      seen.push({ url, body: String(init?.body ?? "") });
      if (url === IB_REGISTER_URL) {
        registered++;
        return new Response(JSON.stringify({ client_id: "nomad-client-1", token_endpoint_auth_method: "none" }), { status: 201 });
      }
      if (url === IB_TOKEN_URL) {
        const p = new URLSearchParams(String(init?.body));
        if (p.get("grant_type") === "refresh_token") return new Response(JSON.stringify(status.refresh === 400 ? { error: "invalid_grant" } : { access_token: "access-2", refresh_token: "refresh-2", expires_in: 3600 }), { status: status.refresh ?? 200 });
        return new Response(JSON.stringify({ access_token: "access-secret", refresh_token: "refresh-secret", expires_in: 600 }), { status: status.token ?? 200 });
      }
      return new Response("unauthorized", { status: 401 });
    }) as typeof fetch;
    return { redis, seen, registeredCount: () => registered, now: { set: (n: number) => (t = n), get: () => t }, ib: ibkrAccounts({ redis, secret: SECRET, fetchImpl, now: () => t }) };
  };

  it("registers Nomad once, signs in with PKCE, and keeps the sign-in sealed", async () => {
    const x = ibkr();
    const url = new URL(await x.ib.start(ACCOUNT, SITE));
    await x.ib.start(ACCOUNT, SITE);
    expect(x.registeredCount()).toBe(1);
    expect(`${url.origin}${url.pathname}`).toBe(IB_AUTHORIZE_URL);
    expect(url.searchParams.get("client_id")).toBe("nomad-client-1");
    expect(url.searchParams.get("redirect_uri")).toBe(`${SITE}/api/ibkr/callback`);
    expect(url.searchParams.get("scope")).toBe("mcp.read mcp.write mcp.orders.stage mcp.orders.submit");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    const state = url.searchParams.get("state")!;
    expect(await x.ib.finish(state, "code-1")).toEqual({ account: ACCOUNT });
    expect(new URLSearchParams(x.seen.find((s) => s.url === IB_TOKEN_URL)!.body).get("code_verifier")).toMatch(/^[\w-]{40,}$/);
    await expect(x.ib.finish(state, "code-1")).rejects.toThrow(/expired/);
    expect(String(await x.redis.cmd(["GET", `nomad:ib:cred:${ACCOUNT.toLowerCase()}`]))).not.toContain("secret");
    expect(await x.ib.status(ACCOUNT)).toMatchObject({ linked: true, expired: false });
  });

  it("renews a sign-in that ran out, and asks again when IBKR refuses the renewal", async () => {
    const x = ibkr({ refresh: 400 });
    const state = new URL(await x.ib.start(ACCOUNT, SITE)).searchParams.get("state")!;
    await x.ib.finish(state, "c");
    x.now.set(x.now.get() + 11 * 60_000);
    await expect(x.ib.session(ACCOUNT)).rejects.toBeInstanceOf(IbNotLinked);
    expect((await x.ib.status(ACCOUNT)).expired).toBe(true);

    const y = ibkr();
    const s2 = new URL(await y.ib.start(ACCOUNT, SITE)).searchParams.get("state")!;
    await y.ib.finish(s2, "c");
    y.now.set(y.now.get() + 11 * 60_000);
    const session = await y.ib.session(ACCOUNT);
    expect(new URLSearchParams(y.seen.at(-1)!.body).get("refresh_token")).toBe("refresh-secret");
    // IBKR's server refuses even the renewed sign-in: renew once more, then mark it ended.
    await expect(session.listTools()).rejects.toBeInstanceOf(IbNotLinked);
    expect((await y.ib.status(ACCOUNT)).expired).toBe(true);
  });

  it("forgets the sign-in and asks IBKR to revoke it", async () => {
    const x = ibkr();
    const state = new URL(await x.ib.start(ACCOUNT, SITE)).searchParams.get("state")!;
    await x.ib.finish(state, "c");
    await x.ib.unlink(ACCOUNT);
    expect((await x.ib.status(ACCOUNT)).linked).toBe(false);
    expect(x.seen.filter((s) => s.url.endsWith("/token/revoke")).length).toBe(2);
  });
});

describe("Security guards", () => {
  it("offers no tool whose name changes something, even one a broker marks read-only", () => {
    const marked = (name: string): McpTool => ({ name, annotations: { readOnlyHint: true } });
    const names = readTools([marked("buy_event_contract"), marked("preflight_order"), marked("flatten_and_go_short"), marked("wait_for_settlement"), marked("get_order_instructions"), marked("get_orders"), marked("get_trades"), marked("list_orders"), marked("get_place_order_form"), marked("search_contracts"), marked("check_setup")]).map((t) => t.name);
    expect(names).toEqual(["get_order_instructions", "get_orders", "get_trades", "list_orders", "search_contracts", "check_setup"]);
  });

  it("never prices an order from another symbol's quote", () => {
    expect(priceFor(JSON.stringify({ quotes: [{ symbol: "MSFT", last: 400 }, { symbol: "AAPL", last: 190 }] }), "AAPL")).toBe(190);
    expect(priceFor(JSON.stringify({ quotes: [{ symbol: "MSFT", last: 400 }] }), "AAPL")).toBeNull();
    expect(priceFor(JSON.stringify({ AAPL: { last: 191 } }), "AAPL")).toBe(191);
    expect(priceFor(JSON.stringify([{ conid: 123, "31": "C2.10" }]), "AAPL", "123")).toBe(2.1);
    expect(priceFor(JSON.stringify([{ last: 5 }]), "AAPL")).toBe(5);
  });

  it("takes a contract id only for options, so a stock order can't be priced from an option", async () => {
    const calls: [string, Record<string, unknown>][] = [];
    const session: IbSession = {
      listTools: async () => IB_TOOLS,
      call: async (name, args) => {
        calls.push([name, args]);
        return name === "get_price_snapshot" ? JSON.stringify([{ conid: 999, last: 1 }, { symbol: "AAPL", last: 200 }]) : "{}";
      }
    };
    const agent = { id: "ag9", name: "Scout", ibAccount: validIbLimits("trade", "100", 3, false) } as unknown as AgentRecord;
    const buy = (await ibkrTools({ session, agent, cache: memCache(), day: "2026-12-23", note: async () => undefined, clientId: () => "c" })).tools.find((t) => t.declaration.name === "ibkr_buy")!;
    expect(await buy.run({ symbol: "AAPL", conid: "999", quantity: 50, order_type: "market", reason: "x" })).toMatch(/over the \$100/);
    expect(calls.some(([, a]) => "conid" in a || "conids" in a)).toBe(false);
  });
});
