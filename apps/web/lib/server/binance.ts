/**
 * Binance for hosted agents: public market data, and the account calls made through Binance's agent server.
 *
 * Market data (symbols, prices, 24h tickers, candles) comes from Binance's public data mirror, data-api.binance.vision,
 * which answers from anywhere (api.binance.com refuses US servers). Account calls (balances, trades, orders) go
 * through Binance's agent server with the creator's sign-in, and only from Nomad's Stockholm route
 * (app/api/binance/act), which the runner calls with a signed body.
 *
 * Binance's agent tools mirror its spot API (spot.getAccount, spot.newOrder, spot.myTrades; seen in public projects
 * built on Binance Agent OS, Dec 2026). Before an order, Nomad reads the order tool's own input schema from Binance and
 * maps its fields to it, so a renamed field fails clearly instead of placing a wrong order.
 */
import { randomBytes } from "node:crypto";
import { concat, keccak256, toHex, type Hex } from "viem";
import { BN_QUOTES } from "../binance/shared";
import type { McpTool } from "./mcp";
import type { BnSession } from "./binance-account";

export const BN_DATA = "https://data-api.binance.vision";

export type BnSymbol = {
  symbol: string;
  status?: string;
  baseAsset: string;
  quoteAsset: string;
  isSpotTradingAllowed?: boolean;
  orderTypes?: string[];
  filters?: { filterType: string; stepSize?: string; minQty?: string; maxQty?: string; minNotional?: string; applyMinToMarket?: boolean }[];
  quoteOrderQtyMarketAllowed?: boolean;
};

type Cache = { cacheGet<T>(key: string): Promise<T | null>; cacheSet(key: string, value: unknown, ttlSeconds: number): Promise<void> };

/** Binance's public market data, kept a while where it changes slowly. */
export function binanceData(d: { fetch?: typeof fetch; cache?: Cache } = {}) {
  const f = d.fetch ?? fetch;
  const get = async (path: string) => {
    const r = await f(`${BN_DATA}${path}`, { cache: "no-store", signal: AbortSignal.timeout(15_000) });
    if (!r.ok) throw new Error(`Binance's market data answered ${r.status}.`);
    return r.json();
  };
  return {
    /** Spot symbols priced in a stablecoin agents use, that Binance trades now. */
    async symbols(): Promise<BnSymbol[]> {
      const kept = await d.cache?.cacheGet<BnSymbol[]>("bn-symbols").catch(() => null);
      if (kept) return kept;
      const j = (await get("/api/v3/exchangeInfo?permissions=SPOT")) as { symbols?: BnSymbol[] };
      const list = (j.symbols ?? []).filter((s) => s.status === "TRADING" && (BN_QUOTES as readonly string[]).includes(s.quoteAsset) && s.isSpotTradingAllowed !== false);
      const slim = list.map((s) => ({ symbol: s.symbol, status: s.status, baseAsset: s.baseAsset, quoteAsset: s.quoteAsset, isSpotTradingAllowed: s.isSpotTradingAllowed, orderTypes: s.orderTypes, quoteOrderQtyMarketAllowed: s.quoteOrderQtyMarketAllowed, filters: (s.filters ?? []).filter((x) => ["LOT_SIZE", "MARKET_LOT_SIZE", "NOTIONAL", "MIN_NOTIONAL"].includes(x.filterType)) }));
      if (slim.length) await d.cache?.cacheSet("bn-symbols", slim, 3600).catch(() => undefined);
      return slim;
    },
    async tickers(): Promise<{ symbol: string; lastPrice: string; priceChangePercent: string; quoteVolume: string }[]> {
      const kept = await d.cache?.cacheGet<{ symbol: string; lastPrice: string; priceChangePercent: string; quoteVolume: string }[]>("bn-tickers").catch(() => null);
      if (kept) return kept;
      const j = (await get("/api/v3/ticker/24hr?type=MINI")) as { symbol: string; lastPrice: string; openPrice?: string; quoteVolume: string; priceChangePercent?: string }[];
      const slim = j
        .filter((t) => (BN_QUOTES as readonly string[]).some((q) => t.symbol.endsWith(q)))
        .map((t) => ({ symbol: t.symbol, lastPrice: t.lastPrice, quoteVolume: t.quoteVolume, priceChangePercent: t.priceChangePercent ?? (Number(t.openPrice) > 0 ? (((Number(t.lastPrice) - Number(t.openPrice)) / Number(t.openPrice)) * 100).toFixed(2) : "0") }));
      await d.cache?.cacheSet("bn-tickers", slim, 120).catch(() => undefined);
      return slim;
    },
    price: async (symbol: string) => Number(((await get(`/api/v3/ticker/price?symbol=${encodeURIComponent(symbol)}`)) as { price?: string }).price),
    klines: async (symbol: string, interval: "1h" | "1d", limit: number) =>
      (await get(`/api/v3/klines?symbol=${encodeURIComponent(symbol)}&interval=${interval}&limit=${limit}`)) as [number, string, string, string, string, string][]
  };
}
export type BinanceData = ReturnType<typeof binanceData>;

/** A quantity rounded down to a symbol's step (e.g. 0.00001000), as Binance wants it. */
export function toStep(amount: number, step: string | undefined): string {
  const s = Number(step);
  if (!(s > 0)) return String(Math.floor(amount * 1e8) / 1e8);
  const places = Math.max(0, (step!.split(".")[1] ?? "").replace(/0+$/, "").length);
  return (Math.floor(amount / s + 1e-9) * s).toFixed(places);
}

/** The smallest order value Binance takes for a symbol's market orders, in its quote asset. */
export function minNotional(s: BnSymbol): number {
  const f = (s.filters ?? []).find((x) => x.filterType === "NOTIONAL" || x.filterType === "MIN_NOTIONAL");
  return f && (f.applyMinToMarket ?? true) ? Number(f.minNotional) || 0 : 0;
}

/** The names Binance's order tool may use for each field Nomad sends. */
const ALIASES: Record<string, string[]> = {
  symbol: ["symbol"],
  side: ["side"],
  type: ["type", "orderType", "order_type"],
  quoteOrderQty: ["quoteOrderQty", "quote_order_qty", "quoteQty"],
  quantity: ["quantity", "qty"],
  newClientOrderId: ["newClientOrderId", "clientOrderId", "new_client_order_id"]
};

/**
 * Maps Nomad's fields onto the tool's own input names, or says which field the tool doesn't take. Fields the tool
 * marks required but Nomad doesn't send also stop it.
 */
export function mapArgs(tool: McpTool, wanted: Record<string, string>, optional: string[] = []): Record<string, string> | { missing: string } {
  const schema = (tool.inputSchema ?? {}) as { properties?: Record<string, unknown>; required?: string[] };
  const props = Object.keys(schema.properties ?? {});
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(wanted)) {
    const name = (ALIASES[k] ?? [k]).find((a) => props.includes(a));
    if (!name) {
      if (optional.includes(k)) continue;
      return { missing: k };
    }
    out[name] = v;
  }
  const unmet = (schema.required ?? []).filter((r) => !(r in out) && !["timestamp", "recvWindow"].includes(r));
  if (unmet.length) return { missing: unmet[0] };
  return out;
}

const parse = (text: string): any => {
  try {
    return JSON.parse(text);
  } catch {
    return { text: text.slice(0, 500) };
  }
};

/** Binance's tools for this sign-in, looked up once per session. */
function tools(s: BnSession) {
  let list: Promise<McpTool[]> | null = null;
  return async (name: string, fallback: RegExp): Promise<McpTool> => {
    const all = await (list ??= s.listTools());
    const t = all.find((x) => x.name === name) ?? all.find((x) => fallback.test(x.name));
    if (!t) throw new Error(`Binance's agent server has no ${name} tool for this sign-in. Check the permissions given to Nomad on Binance.`);
    return t;
  };
}

export type BnOp =
  | { op: "account" }
  | { op: "trades"; symbol: string }
  | { op: "buy"; symbol: string; quoteUsd: string; clientId: string }
  | { op: "sell"; symbol: string; quantity: string; clientId: string };

/** Runs one account call with a creator's Binance session. Called only in the Stockholm route. */
export async function runBinanceOp(s: BnSession, o: BnOp) {
  const tool = tools(s);
  if (o.op === "account") {
    const t = await tool("spot.getAccount", /^spot[._]?get_?account$/i);
    const j = parse(await s.call(t.name, {}));
    const balances = (Array.isArray(j?.balances) ? j.balances : []) as { asset?: string; free?: string; locked?: string }[];
    return { balances: balances.map((b) => ({ asset: String(b.asset ?? ""), free: Number(b.free ?? 0), locked: Number(b.locked ?? 0) })).filter((b) => b.asset && (b.free > 0 || b.locked > 0)) };
  }
  if (o.op === "trades") {
    const t = await tool("spot.myTrades", /^spot[._]?my_?trades$/i);
    const j = parse(await s.call(t.name, { symbol: o.symbol, limit: 20 }));
    const list = (Array.isArray(j) ? j : (j?.trades ?? [])) as { symbol?: string; isBuyer?: boolean; qty?: string; price?: string; quoteQty?: string; time?: number }[];
    return { trades: list.slice(-20).map((x) => ({ side: x.isBuyer ? "BUY" : "SELL", qty: x.qty, price: x.price, quote: x.quoteQty, at: x.time ? new Date(x.time).toISOString() : null })) };
  }
  const t = await tool("spot.newOrder", /^spot[._]?new_?order$/i);
  const wanted: Record<string, string> = o.op === "buy" ? { symbol: o.symbol, side: "BUY", type: "MARKET", quoteOrderQty: o.quoteUsd, newClientOrderId: o.clientId } : { symbol: o.symbol, side: "SELL", type: "MARKET", quantity: o.quantity, newClientOrderId: o.clientId };
  const args = mapArgs(t, wanted, ["newClientOrderId"]);
  if ("missing" in args) throw new Error(`Binance's order tool doesn't take ${args.missing} as Nomad expects, so no order was sent.`);
  const j = parse(await s.call(t.name, args));
  if (j?.code && Number(j.code) < 0) throw new Error(`Binance refused the order (${String(j.msg ?? j.code).slice(0, 160)}).`);
  if (!j?.orderId && !j?.clientOrderId) throw new Error(`Binance didn't confirm the order (${JSON.stringify(j).slice(0, 160)}).`);
  return { orderId: String(j.orderId ?? j.clientOrderId), status: String(j.status ?? ""), executedQty: String(j.executedQty ?? ""), quoteSpent: String(j.cummulativeQuoteQty ?? j.cumulativeQuoteQty ?? "") };
}

/** The runner's signature on a Stockholm call. */
export const bnActSignature = (secret: Hex, body: string) => keccak256(concat([secret, toHex("nomad-binance-act"), toHex(body)]));
export const bnClientOrderId = () => `nomad-${randomBytes(9).toString("base64url")}`;
