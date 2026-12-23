/**
 * The tools an agent with its own instructions gets for its creator's Binance Agentic sub-account.
 *
 * Research (symbols, prices, candles) reads Binance's public market data. Balances, trades and orders go through
 * Binance's agent server with the creator's sign-in, from Nomad's Stockholm route. Orders are spot market orders priced
 * in USDT, USDC or FDUSD only: no margin, futures or convert. Each stays within the creator's limits (the most one order
 * may use, orders a day), carries a fresh client order id, and is written to the agent's moves. Binance keeps the
 * money in the sub-account: agents have no way to withdraw.
 */
import type { AgentRecord } from "../agents/shared";
import { BN_MIN_ORDER_USD, BN_QUOTES } from "../binance/shared";
import type { ExtraTool } from "./agent-tools";
import { bnClientOrderId, minNotional, toStep, type BinanceData, type BnSymbol } from "./binance";

const SERVICE = "Binance";
type Cache = { cacheGet<T>(key: string): Promise<T | null>; cacheSet(key: string, value: unknown, ttlSeconds: number): Promise<void> };
export type BnAct = (op: Record<string, unknown>) => Promise<any>;

const SYMBOL = /^[A-Z0-9]{2,20}$/;
const clean = (s: unknown) => String(s ?? "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
const money = (n: number) => n.toFixed(2);

/** Why an agent may not trade this symbol with a market order, or null when it may. */
export function refusal(s: BnSymbol | undefined, symbol: string): string | null {
  if (!s) return `${symbol} isn't a spot pair priced in ${BN_QUOTES.join(", ")} that Binance trades now. Use binance_find.`;
  if (s.status !== "TRADING" || s.isSpotTradingAllowed === false) return `Binance isn't trading ${symbol} now.`;
  if (s.orderTypes && !s.orderTypes.includes("MARKET")) return `Binance doesn't take market orders for ${symbol}.`;
  return null;
}

export type BnToolDeps = { act: BnAct; data: BinanceData; agent: AgentRecord; cache: Cache; day: string; note(text: string): Promise<void> };

export async function binanceTools(d: BnToolDeps): Promise<{ line: string; tools: ExtraTool[] }> {
  const lim = d.agent.bnAccount!;
  const usedKey = `bn-orders:${d.agent.id}:${d.day}`;
  const used = async () => (await d.cache.cacheGet<number>(usedKey)) ?? 0;
  const symbolOf = async (symbol: string) => (await d.data.symbols()).find((s) => s.symbol === symbol);
  const gate = async () => ((await used()) >= lim.ordersPerDay ? `Today's ${lim.ordersPerDay} Binance orders are used up.` : null);
  const counted = async () => d.cache.cacheSet(usedKey, (await used()) + 1, 2 * 86400);
  const balances = async () => ((await d.act({ op: "account" })) as { balances: { asset: string; free: number; locked: number }[] }).balances;
  const placed = (o: { orderId: string; status: string; executedQty: string; quoteSpent: string }) => ` Order ${o.orderId}${o.status ? ` (${o.status.toLowerCase()})` : ""}${o.quoteSpent ? `, ${o.quoteSpent} spent or received` : ""}.`;

  const tools: ExtraTool[] = [
    {
      service: SERVICE,
      declaration: { name: "binance_balances", description: "Binance (your creator's Agentic sub-account): what it holds, free and locked, including USDT, USDC and FDUSD to buy with." },
      run: async () => JSON.stringify({ balances: (await balances()).slice(0, 60) })
    },
    {
      service: SERVICE,
      declaration: {
        name: "binance_find",
        description: `Binance: find spot pairs you may trade (priced in ${BN_QUOTES.join(", ")}), with price, 24h change and 24h volume.`,
        parameters: { type: "object", properties: { query: { type: "string", description: "A coin's symbol, e.g. 'SOL' or 'BNB'" } }, required: ["query"] }
      },
      run: async (a) => {
        const q = clean(a.query);
        const [symbols, tickers] = await Promise.all([d.data.symbols(), d.data.tickers()]);
        const by = new Map(tickers.map((t) => [t.symbol, t]));
        const hit = symbols.filter((s) => !q || s.baseAsset.includes(q) || s.symbol.startsWith(q));
        hit.sort((x, y) => Number(by.get(y.symbol)?.quoteVolume ?? 0) - Number(by.get(x.symbol)?.quoteVolume ?? 0));
        return JSON.stringify({ pairs: hit.slice(0, 15).map((s) => ({ symbol: s.symbol, coin: s.baseAsset, pricedIn: s.quoteAsset, price: by.get(s.symbol)?.lastPrice, change24hPct: by.get(s.symbol)?.priceChangePercent, volume24h: by.get(s.symbol)?.quoteVolume, smallestOrder: minNotional(s) || undefined })) });
      }
    },
    {
      service: SERVICE,
      declaration: {
        name: "binance_price_history",
        description: "Binance: a pair's price history as candles (open, high, low, close, volume), hourly or daily, newest last.",
        parameters: { type: "object", properties: { symbol: { type: "string", description: "e.g. SOLUSDT" }, every: { type: "string", enum: ["hour", "day"] }, count: { type: "number", description: "How many candles, up to 60" } }, required: ["symbol"] }
      },
      run: async (a) => {
        const symbol = clean(a.symbol);
        if (!SYMBOL.test(symbol)) return "Give a pair like SOLUSDT.";
        const n = Math.min(60, Math.max(5, Math.floor(Number(a.count) || 24)));
        const k = await d.data.klines(symbol, a.every === "day" ? "1d" : "1h", n);
        return JSON.stringify({ symbol, every: a.every === "day" ? "day" : "hour", candles: k.map((c) => [new Date(c[0]).toISOString().slice(0, 16), c[1], c[2], c[3], c[4], c[5]]) });
      }
    },
    {
      service: SERVICE,
      declaration: {
        name: "binance_recent_trades",
        description: "Binance: the sub-account's latest fills in one pair (side, quantity, price, time).",
        parameters: { type: "object", properties: { symbol: { type: "string" } }, required: ["symbol"] }
      },
      run: async (a) => {
        const symbol = clean(a.symbol);
        if (!SYMBOL.test(symbol)) return "Give a pair like SOLUSDT.";
        return JSON.stringify(await d.act({ op: "trades", symbol }));
      }
    },
    {
      service: SERVICE,
      declaration: {
        name: "binance_buy",
        description: `Buys a coin on Binance in your creator's Agentic sub-account with stablecoins (a spot market order), at most $${lim.perOrderUsd}.`,
        parameters: { type: "object", properties: { symbol: { type: "string", description: "e.g. SOLUSDT, from binance_find" }, dollars: { type: "number", description: `${BN_MIN_ORDER_USD} to ${lim.perOrderUsd}` }, reason: { type: "string" } }, required: ["symbol", "dollars", "reason"] }
      },
      run: async (a) => {
        const symbol = clean(a.symbol);
        if (!SYMBOL.test(symbol)) return "Give a pair like SOLUSDT (binance_find finds one).";
        const dollars = Math.floor(Number(a.dollars) * 100) / 100;
        if (dollars > Number(lim.perOrderUsd)) return `Your creator allows at most $${lim.perOrderUsd} an order.`;
        const s = await symbolOf(symbol);
        const why = refusal(s, symbol);
        if (why) return `Not placed: ${why}`;
        const floor = Math.max(BN_MIN_ORDER_USD, minNotional(s!));
        if (!(dollars >= floor)) return `Not placed: Binance's smallest order for ${symbol} is about $${money(floor)}.`;
        if (s!.quoteOrderQtyMarketAllowed === false) return `Not placed: Binance doesn't take dollar-sized market orders for ${symbol}.`;
        const no = await gate();
        if (no) return no;
        // Counted before it is sent, so an order Binance took but didn't confirm in time still counts.
        await counted();
        try {
          const o = await d.act({ op: "buy", symbol, quoteUsd: money(dollars), clientId: bnClientOrderId() });
          const line = `Binance: bought $${money(dollars)} of ${s!.baseAsset} (${symbol}) in its creator's Agentic sub-account.${placed(o)} Reason (its own choice): ${String(a.reason ?? "").slice(0, 300)}`;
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
        name: "binance_sell",
        description: "Sells a coin your creator's Binance Agentic sub-account holds, for the pair's stablecoin (a spot market order): all of it, or part.",
        parameters: { type: "object", properties: { symbol: { type: "string", description: "e.g. SOLUSDT" }, portion: { type: "number", description: "Share of the holding to sell, from 0.01 to 1 (1 sells all of it)" }, reason: { type: "string" } }, required: ["symbol", "reason"] }
      },
      run: async (a) => {
        const symbol = clean(a.symbol);
        if (!SYMBOL.test(symbol)) return "Give a pair like SOLUSDT.";
        const portion = a.portion === undefined ? 1 : Number(a.portion);
        if (!(portion > 0 && portion <= 1)) return "portion must be between 0.01 and 1.";
        const s = await symbolOf(symbol);
        const why = refusal(s, symbol);
        if (why) return `Not placed: ${why}`;
        const no = await gate();
        if (no) return no;
        try {
          const held = (await balances()).find((b) => b.asset === s!.baseAsset)?.free ?? 0;
          if (!(held > 0)) return `The sub-account holds no ${s!.baseAsset} it can sell.`;
          const lot = (s!.filters ?? []).find((f) => f.filterType === "MARKET_LOT_SIZE" && Number(f.stepSize) > 0) ?? (s!.filters ?? []).find((f) => f.filterType === "LOT_SIZE");
          const quantity = toStep(held * portion, lot?.stepSize);
          if (!(Number(quantity) > 0) || (lot?.minQty && Number(quantity) < Number(lot.minQty))) return "That is less than the smallest amount Binance sells.";
          const price = await d.data.price(symbol).catch(() => 0);
          if (price > 0 && Number(quantity) * price < minNotional(s!)) return `That is worth less than Binance's smallest order for ${symbol}.`;
          await counted();
          const o = await d.act({ op: "sell", symbol, quantity, clientId: bnClientOrderId() });
          const line = `Binance: sold ${quantity} ${s!.baseAsset} (${portion === 1 ? "all of it" : `${Math.round(portion * 100)}%`}) for ${s!.quoteAsset} in its creator's Agentic sub-account.${placed(o)} Reason (its own choice): ${String(a.reason ?? "").slice(0, 300)}`;
          await d.note(line);
          return line;
        } catch (e) {
          return `Not placed: ${(e as Error).message.slice(0, 300)}`;
        }
      }
    }
  ];

  const left = Math.max(0, lim.ordersPerDay - (await used()));
  const line = [
    `Binance: your creator connected their Binance Agentic sub-account. You may trade spot there with binance_buy and binance_sell: at most $${lim.perOrderUsd} an order, ${lim.ordersPerDay} orders a day (${left} left today), market orders priced in ${BN_QUOTES.join(", ")}, any time. No margin or futures.`,
    "Research with binance_balances, binance_find, binance_price_history and binance_recent_trades. This is real money in a real Binance account: buy only what your strategy and research support, and say why."
  ].join(" ");
  return { line, tools };
}
