import { describe, expect, it } from "vitest";
import { MemoryRedis } from "../../apps/web/lib/redis";
import type { AgentRecord } from "../../apps/web/lib/agents/shared";
import { lqTradeAction, validLqLimits, LQ_MCP_URL } from "../../apps/web/lib/liquid/shared";
import { liquidAccounts, LQ_AUTHORIZE_URL, LQ_REGISTER_URL, LQ_TOKEN_URL, type LqSession } from "../../apps/web/lib/server/liquid-account";
import { closeTool, liquidTools, lqReads, openArgs, openTool, ticker } from "../../apps/web/lib/server/liquid-tools";
import type { McpTool } from "../../apps/web/lib/server/mcp";
import { stepKind } from "../../apps/web/lib/live/shared";

const SECRET = `0x${"cd".repeat(32)}` as const;
const OWNER = "0x3333333333333333333333333333333333333333" as const;

const t = (name: string, properties: Record<string, unknown> = {}, required: string[] = [], annotations?: McpTool["annotations"]): McpTool => ({ name, description: name, inputSchema: { type: "object", properties, required }, ...(annotations ? { annotations } : {}) });
const TOOLS: McpTool[] = [
  t("get_portfolio"),
  t("market_analysis", { symbol: { type: "string" } }, ["symbol"]),
  t("search_markets", { query: { type: "string" } }),
  t("place_order", { symbol: { type: "string" }, side: { type: "string", enum: ["buy", "sell"] }, collateral_usd: { type: "number", description: "Collateral in USD" }, leverage: { type: "number" }, order_type: { type: "string", enum: ["market", "limit"] }, stop_loss: { type: "number" } }, ["symbol", "side", "collateral_usd"]),
  t("place_batch_orders", { orders: { type: "array" } }, ["orders"]),
  t("close_position", { symbol: { type: "string" } }, ["symbol"]),
  t("close_all_positions"),
  t("cancel_order", { order_id: { type: "string" } }, ["order_id"]),
  t("set_leverage", { symbol: { type: "string" }, leverage: { type: "number" } }),
  t("enable_automated_trading", { max_notional: { type: "number" } }),
  t("withdraw_funds", { amount: { type: "number" } })
];

function session(tools = TOOLS) {
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  const s: LqSession = { listTools: async () => tools, call: async (name, args) => (calls.push({ name, args }), JSON.stringify({ ok: true, order_id: "o1" })) };
  return { s, calls };
}
function cache() {
  const m = new Map<string, unknown>();
  return { cacheGet: async <T,>(k: string) => (m.get(k) as T) ?? null, cacheSet: async (k: string, v: unknown) => void m.set(k, v) };
}
const agent = (l = { perOrderUsd: "30", ordersPerDay: 2, maxLeverage: 3 }) => ({ id: "ag1", name: "Scout", lqAccount: l }) as unknown as AgentRecord;

describe("Liquid limits", () => {
  it("takes Liquid's $15 minimum, orders a day and leverage", () => {
    expect(validLqLimits("15", 2, 3)).toEqual({ perOrderUsd: "15", ordersPerDay: 2, maxLeverage: 3 });
    expect(() => validLqLimits("10", 2, 3)).toThrow(/\$15/);
    expect(() => validLqLimits("20", 11, 3)).toThrow(/Orders a day/);
    expect(() => validLqLimits("20", 2, 51)).toThrow(/Leverage/);
    expect(lqTradeAction({ perOrderUsd: "20", ordersPerDay: 2, maxLeverage: 3 })).toBe("trade my liquid account with 20 usd an order, 2 orders a day, up to 3x");
  });
});

describe("Liquid's tools", () => {
  it("offers only reading tools as they are, never settings, automation or withdrawals", () => {
    expect(lqReads(TOOLS).map((x) => x.name)).toEqual(["get_portfolio", "market_analysis", "search_markets"]);
  });
  it("finds the tool that opens one position and the one that closes one, never a batch or close-all", () => {
    expect(openTool(TOOLS)?.name).toBe("place_order");
    expect(closeTool(TOOLS)?.name).toBe("close_position");
  });
  it("maps an order only in dollars, and refuses a size it can't read as dollars", () => {
    const o = { symbol: "TSLA", direction: "short" as const, usd: 20, leverage: 2, stopLoss: 300, reason: "earnings" };
    expect(openArgs(TOOLS[3], o)).toEqual({ args: { symbol: "TSLA", side: "sell", collateral_usd: 20, leverage: 2, order_type: "market", stop_loss: 300 } });
    expect(openArgs(t("open_position", { market: { type: "string" }, is_long: { type: "boolean" }, notional_usd: { type: "number", description: "Position size in USD" } }, ["market", "is_long", "notional_usd"]), o)).toEqual({ args: { market: "TSLA", is_long: false, notional_usd: 40 } });
    expect(openArgs(t("place_order", { symbol: { type: "string" }, side: { type: "string" }, size: { type: "number", description: "Size in coins" } }, ["symbol", "side", "size"]), o)).toEqual({ missing: "size" });
  });
  it("reads a ticker without its market dressing", () => {
    expect(ticker("TSLA-PERP")).toBe("TSLA");
    expect(ticker("tsla/usd")).toBe("TSLA");
    expect(ticker("BTC")).toBe("BTC");
  });
});

describe("Liquid orders", () => {
  it("opens a short within the limits and writes it as a hedge for a stock token it holds", async () => {
    const { s, calls } = session();
    const notes: string[] = [];
    const r = await liquidTools({ session: s, agent: agent(), cache: cache(), day: "d", held: ["TSLA"], note: async (x) => void notes.push(x) });
    expect(r.line).toMatch(/You hold TSLA as tokens on Robinhood Chain/);
    const open = r.tools.find((x) => x.declaration.name === "liquid_open")!;
    const out = await open.run({ symbol: "TSLA", direction: "short", usd: 20, leverage: 2, stop_loss_price: 300, reason: "earnings risk" });
    expect(out).toMatch(/^Liquid: opened a \$20\.00 short on TSLA at 2x, stop loss \$300, hedging its TSLA on Robinhood Chain/);
    expect(calls).toEqual([{ name: "place_order", args: { symbol: "TSLA", side: "sell", collateral_usd: 20, leverage: 2, order_type: "market", stop_loss: 300 } }]);
    expect(notes).toHaveLength(1);
  });
  it("refuses over the dollars an order, under Liquid's minimum, over the leverage, and past the orders a day", async () => {
    const { s, calls } = session();
    const r = await liquidTools({ session: s, agent: agent({ perOrderUsd: "30", ordersPerDay: 1, maxLeverage: 3 }), cache: cache(), day: "d", held: [], note: async () => undefined });
    const open = r.tools.find((x) => x.declaration.name === "liquid_open")!;
    expect(await open.run({ symbol: "BTC", direction: "long", usd: 31, reason: "x" })).toMatch(/over the \$30/);
    expect(await open.run({ symbol: "BTC", direction: "long", usd: 10, reason: "x" })).toMatch(/smallest order is \$15/);
    expect(await open.run({ symbol: "BTC", direction: "long", usd: 20, leverage: 4, reason: "x" })).toMatch(/over the 3x/);
    expect(await open.run({ symbol: "BTC", direction: "long", usd: 20, reason: "x" })).toMatch(/^Liquid: opened a \$20\.00 long on BTC at 1x/);
    expect(await open.run({ symbol: "ETH", direction: "long", usd: 20, reason: "x" })).toMatch(/used up/);
    expect(calls).toHaveLength(1);
  });
  it("always lets it close a position, even with today's orders used up", async () => {
    const { s, calls } = session();
    const r = await liquidTools({ session: s, agent: agent({ perOrderUsd: "30", ordersPerDay: 1, maxLeverage: 3 }), cache: cache(), day: "d", held: [], note: async () => undefined });
    await r.tools.find((x) => x.declaration.name === "liquid_open")!.run({ symbol: "TSLA", direction: "short", usd: 20, reason: "x" });
    expect(await r.tools.find((x) => x.declaration.name === "liquid_close")!.run({ symbol: "TSLA", reason: "risk passed" })).toMatch(/^Liquid: closed its TSLA position/);
    expect(calls.map((c) => c.name)).toEqual(["place_order", "close_position"]);
  });
  it("offers no withdraw, transfer, leverage or automation tool to the agent", async () => {
    const { s } = session();
    const r = await liquidTools({ session: s, agent: agent(), cache: cache(), day: "d", held: [], note: async () => undefined });
    const names = r.tools.map((x) => x.declaration.name);
    expect(names).toEqual(["liquid_get_portfolio", "liquid_market_analysis", "liquid_search_markets", "liquid_open", "liquid_close", "liquid_cancel"]);
  });
  it("counts as a trade on Live", () => {
    expect(stepKind("Liquid", "liquid_open")).toBe("trade");
    expect(stepKind("Liquid", "liquid_close")).toBe("trade");
    expect(stepKind("Liquid", "liquid_get_portfolio")).toBe("research");
  });
});

describe("Liquid sign-in", () => {
  it("registers Nomad once, asks only to read and trade, and keeps the sign-in", async () => {
    const seen: { url: string; body: string }[] = [];
    const f = (async (url: string, init?: RequestInit) => {
      seen.push({ url, body: String(init?.body ?? "") });
      if (url === LQ_REGISTER_URL) return new Response(JSON.stringify({ client_id: "nomad-client-1" }), { status: 201 });
      if (url === LQ_TOKEN_URL) return new Response(JSON.stringify({ access_token: "at", refresh_token: "rt", expires_in: 3600 }), { status: 200 });
      return new Response("{}", { status: 404 });
    }) as typeof fetch;
    const lq = liquidAccounts({ redis: new MemoryRedis(), secret: SECRET, fetchImpl: f, now: () => 1000 });
    const url = new URL(await lq.start(OWNER, "https://www.thenomad.website/"));
    await lq.start(OWNER, "https://www.thenomad.website");
    expect(seen.filter((x) => x.url === LQ_REGISTER_URL)).toHaveLength(1);
    expect(JSON.parse(seen[0].body)).toMatchObject({ client_name: "Nomad", redirect_uris: ["https://www.thenomad.website/api/liquid/callback"], token_endpoint_auth_method: "none", scope: "read trade" });
    expect(`${url.origin}${url.pathname}`).toBe(LQ_AUTHORIZE_URL);
    expect(url.searchParams.get("client_id")).toBe("nomad-client-1");
    expect(url.searchParams.get("scope")).toBe("read trade");
    expect(url.searchParams.get("resource")).toBe(LQ_MCP_URL);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    await lq.finish(url.searchParams.get("state")!, "code1");
    expect(await lq.status(OWNER)).toEqual({ linked: true, expired: false, connectedAt: 1000 });
    await expect(lq.finish(url.searchParams.get("state")!, "code1")).rejects.toThrow(/expired/);
    await lq.unlink(OWNER);
    expect((await lq.status(OWNER)).linked).toBe(false);
  });
});
