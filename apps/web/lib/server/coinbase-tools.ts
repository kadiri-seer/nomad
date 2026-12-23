/**
 * The tools an agent with its own instructions gets for its creator's Coinbase portfolio (Advanced Trade, through the
 * trade-only key they connected; see coinbase-account.ts).
 *
 * Research is read-only: balances, finding products, a product's price and state, price history and recent fills.
 * Orders go through coinbase_buy and coinbase_sell only: market orders against USD or USDC, crypto (spot) and, when
 * the creator allows it, US stocks in regular hours. No futures, perpetuals or options. Each order stays within the
 * creator's limits (the most one order may use, orders a day), is previewed by Coinbase first and refused if the
 * preview finds a problem, and carries a fresh client order id so a retry can't place it twice. Every order is written
 * to the agent's moves. Coinbase's own spend limits and automatic stop apply on top.
 */
import { randomUUID } from "node:crypto";
import type { AgentRecord } from "../agents/shared";
import type { CbMarket } from "../coinbase/shared";
import type { ExtraTool } from "./agent-tools";
import type { CbApi } from "./coinbase";
import { usMarket } from "./robinhood-tools";

const SERVICE = "Coinbase";
type Cache = { cacheGet<T>(key: string): Promise<T | null>; cacheSet(key: string, value: unknown, ttlSeconds: number): Promise<void> };

export type CbProduct = {
  product_id: string;
  product_type?: string;
  price?: string;
  price_percentage_change_24h?: string;
  volume_24h?: string;
  approximate_quote_24h_volume?: string;
  base_increment?: string;
  quote_increment?: string;
  quote_min_size?: string;
  base_min_size?: string;
  quote_currency_id?: string;
  base_currency_id?: string;
  base_display_symbol?: string;
  quote_display_symbol?: string;
  display_name?: string;
  base_name?: string;
  status?: string;
  trading_disabled?: boolean;
  is_disabled?: boolean;
  cancel_only?: boolean;
  limit_only?: boolean;
  post_only?: boolean;
  view_only?: boolean;
  auction_mode?: boolean;
  equity_product_details?: { ticker?: string; trading_halted?: boolean; liquidate_only?: boolean; fractionable?: boolean; current_session?: string };
};

const QUOTES = ["USD", "USDC"];
const PRODUCT = /^[A-Z0-9][A-Z0-9.]{0,14}(-[A-Z0-9]{2,12}){1,3}$/;
const clean = (s: unknown) => String(s ?? "").trim().toUpperCase();
const num = (s: unknown) => (Number.isFinite(Number(s)) ? Number(s) : null);
const money = (n: number) => n.toFixed(2);

/** The kind of market a product is in, for the creator's choice: crypto (spot) or stocks; anything else is refused. */
export function marketOf(p: CbProduct): CbMarket | null {
  if (p.product_type === "SPOT") return "crypto";
  if (p.product_type === "EQUITY") return "stocks";
  return null;
}

/** Why an agent may not trade this product now, or null when it may. */
export function refusal(p: CbProduct, markets: CbMarket[], side: "BUY" | "SELL", now: number): string | null {
  const m = marketOf(p);
  if (!m) return `${p.product_id} is a ${String(p.product_type ?? "different").toLowerCase()} product. Agents trade crypto and US stocks only, with no futures, perpetuals or options.`;
  if (!markets.includes(m)) return `Your creator didn't allow ${m} on Coinbase.`;
  const quote = clean(p.quote_currency_id ?? p.product_id.split("-")[1]);
  if (!QUOTES.includes(quote)) return `${p.product_id} is priced in ${quote}. Trade pairs against USD or USDC.`;
  if (p.trading_disabled || p.is_disabled || p.cancel_only || p.view_only || p.auction_mode) return `Coinbase isn't taking orders for ${p.product_id} now.`;
  if (p.limit_only || p.post_only) return `Coinbase takes only limit orders for ${p.product_id} now, and agents place market orders.`;
  if (m === "stocks") {
    const e = p.equity_product_details ?? {};
    if (e.trading_halted) return `${p.product_id} is halted.`;
    if (side === "BUY" && e.liquidate_only) return `Coinbase allows only selling ${p.product_id} now.`;
    if (side === "BUY" && e.fractionable === false) return `${p.product_id} can't be bought in dollar amounts.`;
    const u = usMarket(now);
    if (!u.open) return `The US stock market is closed now (${u.clock}). Stock orders go through Monday to Friday, 9:30 to 16:00 New York time.`;
  }
  return null;
}

/** An amount rounded down to a product's increment (e.g. 0.00000001), as Coinbase wants it. */
export function toIncrement(amount: number, increment: string | undefined): string {
  const inc = Number(increment);
  if (!(inc > 0)) return String(Math.floor(amount * 1e8) / 1e8);
  const places = Math.max(0, (increment!.split(".")[1] ?? "").replace(/0+$/, "").length);
  const v = Math.floor(amount / inc + 1e-9) * inc;
  return v.toFixed(places);
}

type Amount = { value?: string; currency?: string };
/**
 * Stock holdings, from the key's portfolio breakdown: Coinbase lists them there, not with the crypto and cash
 * balances. Each position's ticker is the currency of its equity amounts.
 */
export async function stockHoldings(api: CbApi): Promise<{ symbol: string; shares: number; valueUsd: number | null }[]> {
  const perm = (await api.get("/api/v3/brokerage/key_permissions")) as { portfolio_uuid?: string };
  if (!perm.portfolio_uuid) return [];
  const r = (await api.get(`/api/v3/brokerage/portfolios/${encodeURIComponent(perm.portfolio_uuid)}`)) as {
    breakdown?: { equity_positions?: { available_to_trade_equity?: Amount; total_balance_equity?: Amount; total_balance_fiat?: Amount }[] };
  };
  return (r.breakdown?.equity_positions ?? [])
    .map((p) => ({
      symbol: clean(p.available_to_trade_equity?.currency ?? p.total_balance_equity?.currency),
      shares: num(p.available_to_trade_equity?.value) ?? 0,
      valueUsd: num(p.total_balance_fiat?.value)
    }))
    .filter((p) => p.symbol && p.shares > 0);
}

export type CbToolDeps = {
  api: CbApi;
  agent: AgentRecord;
  cache: Cache;
  now: number;
  day: string;
  note(text: string): Promise<void>;
  clock?: () => number;
};

/** The prompt line describing the portfolio and limits, and the tools. */
export async function coinbaseTools(d: CbToolDeps): Promise<{ line: string; tools: ExtraTool[] }> {
  const lim = d.agent.cbAccount!;
  const usedKey = `cb-orders:${d.agent.id}:${d.day}`;
  const used = async () => (await d.cache.cacheGet<number>(usedKey)) ?? 0;
  const clock = d.clock ?? Date.now;

  const product = async (id: string): Promise<CbProduct> => {
    const p = (await d.api.get(`/api/v3/brokerage/products/${encodeURIComponent(id)}`, { get_tradability_status: "true" })) as CbProduct;
    if (!p?.product_id) throw new Error(`Coinbase has no product ${id}.`);
    return p;
  };
  const balances = async () => {
    const r = (await d.api.get("/api/v3/brokerage/accounts", { limit: 250 })) as { accounts?: { currency?: string; available_balance?: { value?: string }; hold?: { value?: string } }[] };
    return (r.accounts ?? [])
      .map((a) => ({ currency: clean(a.currency), available: num(a.available_balance?.value) ?? 0, hold: num(a.hold?.value) ?? 0 }))
      .filter((a) => a.currency && (a.available > 0 || a.hold > 0));
  };
  const list = async (type: "SPOT" | "EQUITY"): Promise<CbProduct[]> => {
    const key = `cb-products:${type}`;
    const kept = await d.cache.cacheGet<CbProduct[]>(key).catch(() => null);
    if (kept) return kept;
    const r = (await d.api.get("/api/v3/brokerage/products", { product_type: type, limit: 1000 })) as { products?: CbProduct[] };
    const slim = (r.products ?? [])
      .filter((p) => QUOTES.includes(clean(p.quote_currency_id ?? p.product_id?.split("-")[1])) && !p.trading_disabled && !p.is_disabled)
      .map((p) => ({ product_id: p.product_id, product_type: p.product_type, price: p.price, price_percentage_change_24h: p.price_percentage_change_24h, approximate_quote_24h_volume: p.approximate_quote_24h_volume, display_name: p.display_name, base_name: p.base_name }));
    if (slim.length) await d.cache.cacheSet(key, slim, 600).catch(() => undefined);
    return slim;
  };
  const gate = async (): Promise<string | null> => ((await used()) >= lim.ordersPerDay ? `Today's ${lim.ordersPerDay} Coinbase orders are used up.` : null);

  /** Coinbase previews the order first; anything it flags stops it. Then the order, with a fresh id. */
  const place = async (p: CbProduct, side: "BUY" | "SELL", size: { quote_size: string } | { base_size: string }) => {
    const order_configuration = { market_market_ioc: size };
    const equity = marketOf(p) === "stocks" ? { equity_order_metadata: { equity_trading_session: "EQUITY_TRADING_SESSION_NORMAL", displayed_order_config: "MARKET_GFD" } } : {};
    const preview = (await d.api.post("/api/v3/brokerage/orders/preview", { product_id: p.product_id, side, order_configuration, ...equity })) as {
      preview_id?: string;
      errs?: unknown[];
      warning?: unknown[];
      order_total?: string;
      commission_total?: string;
      est_average_filled_price?: string;
    };
    const errs = (preview.errs ?? []).map(String).filter((e) => e && e !== "PREVIEW_NO_ERROR" && !/UNKNOWN/.test(e));
    if (errs.length) throw new Error(`Coinbase's preview refused it (${errs.slice(0, 3).join(", ")}).`);
    // Counted before it is sent, so an order Coinbase took but didn't confirm in time still counts.
    await d.cache.cacheSet(usedKey, (await used()) + 1, 2 * 86400);
    const r = (await d.api.post("/api/v3/brokerage/orders", { client_order_id: randomUUID(), product_id: p.product_id, side, order_configuration, ...equity, ...(preview.preview_id ? { preview_id: preview.preview_id } : {}) })) as {
      success?: boolean;
      success_response?: { order_id?: string };
      error_response?: { message?: string; error_details?: string; new_order_failure_reason?: string };
    };
    if (!r.success) {
      const e = r.error_response ?? {};
      throw new Error(`Coinbase didn't place it (${String(e.error_details ?? e.message ?? e.new_order_failure_reason ?? "no reason given").slice(0, 160)}).`);
    }
    return { orderId: r.success_response?.order_id ?? null, total: num(preview.order_total), fee: num(preview.commission_total), price: num(preview.est_average_filled_price) };
  };
  const placedText = (o: { orderId: string | null; total: number | null; fee: number | null; price: number | null }) =>
    `${o.price ? ` Estimated price ${o.price}.` : ""}${o.fee !== null ? ` Fee about $${money(o.fee)}.` : ""}${o.orderId ? ` Order ${o.orderId}.` : ""}`;

  const tools: ExtraTool[] = [
    {
      service: SERVICE,
      declaration: { name: "coinbase_balances", description: "Coinbase (your creator's portfolio): what it holds: crypto and cash (USD and USDC to buy with), available and on hold, and any US stocks." },
      run: async () => {
        const [cash, stocks] = await Promise.all([balances(), lim.markets.includes("stocks") ? stockHoldings(d.api).catch(() => null) : Promise.resolve([])]);
        return JSON.stringify({ balances: cash.slice(0, 60), ...(lim.markets.includes("stocks") ? { stocks: stocks ?? "Coinbase didn't list the stock holdings just now." } : {}) });
      }
    },
    {
      service: SERVICE,
      declaration: {
        name: "coinbase_find",
        description: `Coinbase: find products you may trade by name or symbol, with price, 24h change and 24h volume. ${lim.markets.includes("stocks") ? "Use kind 'stocks' for US stocks, 'crypto' for crypto." : "Crypto only."}`,
        parameters: { type: "object", properties: { query: { type: "string", description: "Name or symbol, e.g. 'solana', 'BTC' or 'apple'" }, kind: { type: "string", enum: lim.markets } }, required: ["query"] }
      },
      run: async (a) => {
        const kind = (lim.markets as string[]).includes(String(a.kind)) ? (String(a.kind) as CbMarket) : lim.markets[0];
        const q = String(a.query ?? "").trim().toLowerCase();
        const all = await list(kind === "stocks" ? "EQUITY" : "SPOT");
        const hit = all.filter((p) => !q || `${p.product_id} ${p.display_name ?? ""} ${p.base_name ?? ""}`.toLowerCase().includes(q));
        hit.sort((x, y) => (num(y.approximate_quote_24h_volume) ?? 0) - (num(x.approximate_quote_24h_volume) ?? 0));
        return JSON.stringify({ products: hit.slice(0, 15).map((p) => ({ id: p.product_id, name: p.base_name ?? p.display_name, price: p.price, change24hPct: p.price_percentage_change_24h, volume24hUsd: p.approximate_quote_24h_volume })) });
      }
    },
    {
      service: SERVICE,
      declaration: {
        name: "coinbase_product",
        description: "Coinbase: one product's price, 24h change and volume, smallest order, and whether it can be traded now.",
        parameters: { type: "object", properties: { product_id: { type: "string", description: "e.g. BTC-USD, from coinbase_find" } }, required: ["product_id"] }
      },
      run: async (a) => {
        const id = clean(a.product_id);
        if (!PRODUCT.test(id)) return "Give a product id like BTC-USD (coinbase_find finds one).";
        const p = await product(id);
        return JSON.stringify({
          id: p.product_id,
          kind: marketOf(p) ?? p.product_type,
          name: p.base_name ?? p.display_name,
          price: p.price,
          change24hPct: p.price_percentage_change_24h,
          volume24h: p.volume_24h,
          smallestBuyUsd: p.quote_min_size,
          tradableByYouNow: refusal(p, lim.markets, "BUY", clock()) ?? "yes"
        });
      }
    },
    {
      service: SERVICE,
      declaration: {
        name: "coinbase_price_history",
        description: "Coinbase: price history of a product as candles (open, high, low, close, volume), hourly or daily, newest last.",
        parameters: { type: "object", properties: { product_id: { type: "string" }, every: { type: "string", enum: ["hour", "day"] }, count: { type: "number", description: "How many candles, up to 60" } }, required: ["product_id"] }
      },
      run: async (a) => {
        const id = clean(a.product_id);
        if (!PRODUCT.test(id)) return "Give a product id like BTC-USD.";
        const step = a.every === "day" ? 86_400 : 3_600;
        const n = Math.min(60, Math.max(5, Math.floor(Number(a.count) || 24)));
        const end = Math.floor(clock() / 1000);
        const r = (await d.api.get(`/api/v3/brokerage/products/${encodeURIComponent(id)}/candles`, { start: end - n * step, end, granularity: step === 86_400 ? "ONE_DAY" : "ONE_HOUR" })) as { candles?: { start?: string; open?: string; high?: string; low?: string; close?: string; volume?: string }[] };
        const c = (r.candles ?? []).slice(0, n).reverse();
        return JSON.stringify({ product: id, every: step === 86_400 ? "day" : "hour", candles: c.map((x) => [new Date(Number(x.start) * 1000).toISOString().slice(0, 16), x.open, x.high, x.low, x.close, x.volume]) });
      }
    },
    {
      service: SERVICE,
      declaration: { name: "coinbase_recent_fills", description: "Coinbase: the latest filled orders in your creator's portfolio (product, side, size, price, time)." },
      run: async () => {
        const r = (await d.api.get("/api/v3/brokerage/orders/historical/fills", { limit: 20 })) as { fills?: { product_id?: string; side?: string; size?: string; price?: string; trade_time?: string; commission?: string }[] };
        return JSON.stringify({ fills: (r.fills ?? []).map((f) => ({ product: f.product_id, side: f.side, size: f.size, price: f.price, fee: f.commission, at: f.trade_time })) });
      }
    },
    {
      service: SERVICE,
      declaration: {
        name: "coinbase_buy",
        description: `Buys on Coinbase in your creator's portfolio with dollars (a market order against USD or USDC), at most $${lim.perOrderUsd}. ${lim.markets.includes("stocks") ? "US stocks only in regular hours. " : ""}Coinbase previews it first and refuses anything that would fail.`,
        parameters: { type: "object", properties: { product_id: { type: "string", description: "e.g. BTC-USD, from coinbase_find" }, dollars: { type: "number", description: `1 to ${lim.perOrderUsd}` }, reason: { type: "string" } }, required: ["product_id", "dollars", "reason"] }
      },
      run: async (a) => {
        const id = clean(a.product_id);
        if (!PRODUCT.test(id)) return "Give a product id like BTC-USD (coinbase_find finds one).";
        const dollars = Math.floor(Number(a.dollars) * 100) / 100;
        if (!(dollars >= 1)) return "An order needs at least $1.";
        if (dollars > Number(lim.perOrderUsd)) return `Your creator allows at most $${lim.perOrderUsd} an order.`;
        const no = await gate();
        if (no) return no;
        try {
          const p = await product(id);
          const why = refusal(p, lim.markets, "BUY", clock());
          if (why) return `Not placed: ${why}`;
          if (num(p.quote_min_size) !== null && dollars < num(p.quote_min_size)!) return `Not placed: Coinbase's smallest order for ${id} is $${p.quote_min_size}.`;
          const o = await place(p, "BUY", { quote_size: toIncrement(dollars, p.quote_increment ?? "0.01") });
          const line = `Coinbase: placed an order to buy $${money(dollars)} of ${id} in its creator's portfolio.${placedText(o)} Reason (its own choice): ${String(a.reason ?? "").slice(0, 300)}`;
          await d.note(line);
          return line;
        } catch (e) {
          return `Not placed: ${(e as Error).message.slice(0, 300)}`;
        }
      }
    },
    {
      service: SERVICE,
      declaration: {
        name: "coinbase_sell",
        description: "Sells something your creator's Coinbase portfolio holds (a market order against USD or USDC): all of it, or part.",
        parameters: { type: "object", properties: { product_id: { type: "string", description: "e.g. ETH-USD" }, portion: { type: "number", description: "Share of the holding to sell, from 0.01 to 1 (1 sells all of it)" }, reason: { type: "string" } }, required: ["product_id", "reason"] }
      },
      run: async (a) => {
        const id = clean(a.product_id);
        if (!PRODUCT.test(id)) return "Give a product id like ETH-USD.";
        const portion = a.portion === undefined ? 1 : Number(a.portion);
        if (!(portion > 0 && portion <= 1)) return "portion must be between 0.01 and 1.";
        const no = await gate();
        if (no) return no;
        try {
          const p = await product(id);
          const why = refusal(p, lim.markets, "SELL", clock());
          if (why) return `Not placed: ${why}`;
          const stock = marketOf(p) === "stocks";
          const base = clean(stock ? (p.equity_product_details?.ticker ?? p.base_display_symbol ?? id.split("-")[0]) : (p.base_currency_id ?? p.base_display_symbol ?? id.split("-")[0]));
          const available = stock ? ((await stockHoldings(d.api)).find((h) => h.symbol === base)?.shares ?? 0) : ((await balances()).find((b) => b.currency === base)?.available ?? 0);
          if (!(available > 0)) return `The portfolio holds no ${base} it can sell.`;
          const size = toIncrement(available * portion, p.base_increment);
          if (!(Number(size) > 0) || (num(p.base_min_size) !== null && Number(size) < num(p.base_min_size)!)) return "That is less than the smallest amount Coinbase sells.";
          const o = await place(p, "SELL", { base_size: size });
          const line = `Coinbase: placed an order to sell ${size} ${base} (${portion === 1 ? "all of it" : `${Math.round(portion * 100)}%`}) in its creator's portfolio.${placedText(o)} Reason (its own choice): ${String(a.reason ?? "").slice(0, 300)}`;
          await d.note(line);
          return line;
        } catch (e) {
          return `Not placed: ${(e as Error).message.slice(0, 300)}`;
        }
      }
    }
  ];

  const left = Math.max(0, lim.ordersPerDay - (await used()));
  const u = usMarket(d.now);
  const line = [
    `Coinbase: your creator connected their Coinbase portfolio. You may trade ${lim.markets.includes("stocks") ? "crypto and US stocks" : "crypto"} there with coinbase_buy and coinbase_sell: at most $${lim.perOrderUsd} an order, ${lim.ordersPerDay} orders a day (${left} left today), market orders against USD or USDC.${lim.markets.includes("stocks") ? ` Stocks trade only in US regular hours (it is ${u.clock}, so the market is ${u.open ? "open" : "closed"}); crypto trades any time.` : " Crypto trades any time."} No futures, perpetuals or options.`,
    "Research with coinbase_balances, coinbase_find, coinbase_product, coinbase_price_history and coinbase_recent_fills. This is real money in a real Coinbase account: buy only what your strategy and research support, and say why."
  ].join(" ");
  return { line, tools };
}
