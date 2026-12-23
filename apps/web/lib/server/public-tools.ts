/**
 * The tools an agent with its own instructions gets for its creator's Public.com brokerage account.
 *
 * Public's read-only tools (portfolio, quotes, price history, instruments, option chains and greeks, bonds, prediction
 * market events) are offered as they are, named public_<Public's name>, with their inputs cleaned to plain JSON Schema.
 * Orders go only through Nomad's own tools, in the markets the creator allows:
 *
 * - public_buy and public_sell: stocks and ETFs, crypto, and single options (bought to open, sold to close).
 * - public_option_spread: call and put debit spreads, whose most it can lose is what it pays.
 * - public_buy_event: prediction market contracts, at a limit price.
 *
 * Each order is checked with Public's own preflight first, priced, kept within the creator's limits (the most one
 * order may use, orders a day), and written to the agent's moves with its reason. Sells need a holding Public shows,
 * so nothing is ever sold short, and Public's short, flatten and credit-spread tools are never offered. Nomad's
 * sign-in can't move money in or out of the account.
 */
import type { AgentRecord } from "../agents/shared";
import { PB_MIN_ORDER_USD, type PbMarket } from "../public-com/shared";
import type { ExtraTool } from "./agent-tools";
import { cleanSchema, priceFor, readTools } from "./ibkr-tools";
import type { McpTool } from "./mcp";
import type { PbSession } from "./public-account";

const SERVICE = "Public";
type Cache = { cacheGet<T>(key: string): Promise<T | null>; cacheSet(key: string, value: unknown, ttlSeconds: number): Promise<void> };

const STOCK = /^[A-Z][A-Z0-9.]{0,9}$/;
const CRYPTO = /^[A-Z0-9]{2,10}(-USD)?$/;
/** An OCC option symbol, e.g. AAPL250117C00150000. */
const OSI = /^[A-Z]{1,6}\d{6}[CP]\d{8}$/;
const CONTRACT = /^[A-Za-z0-9._:-]{3,80}$/;
const ANSWER_MAX = 6000;
const money = (n: number) => n.toFixed(2);
const clip = (s: string) => (s.length > ANSWER_MAX ? `${s.slice(0, ANSWER_MAX)}...` : s);

type Props = Record<string, { type?: unknown; enum?: unknown[] }>;
const propsOf = (t: McpTool | undefined): Props => (((t?.inputSchema ?? {}) as { properties?: Props }).properties ?? {});

/** One value as the tool's input takes it: the allowed value matching ours, a number when it wants a number. */
function fit(p: Props[string] | undefined, v: string | number, kind: "word" | "number" = "word"): unknown {
  if (p?.type === "array") return [v];
  if (p && Array.isArray(p.enum)) return p.enum.find((e) => String(e).toLowerCase() === String(v).toLowerCase()) ?? p.enum.find((e) => String(e).toLowerCase().replace(/[^a-z]/g, "") === String(v).toLowerCase().replace(/[^a-z]/g, "")) ?? v;
  const t = Array.isArray(p?.type) ? p!.type : [p?.type];
  if (kind === "number" && (t.includes("number") || t.includes("integer"))) return Number(v);
  if (kind === "number" && t.includes("string")) return String(v);
  return v;
}

/** Keeps only the inputs the tool has, as it takes them. */
export function argsFor(t: McpTool | undefined, want: Record<string, { v: string | number | undefined; kind?: "word" | "number" }>): Record<string, unknown> {
  const p = propsOf(t);
  const out: Record<string, unknown> = {};
  for (const [k, { v, kind }] of Object.entries(want)) if (v !== undefined && k in p) out[k] = fit(p[k], v, kind);
  return out;
}

/** How much of a symbol Public shows the account holding, or null when its answer doesn't say. */
export function heldIn(text: string, symbol: string): number | null {
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    return null;
  }
  const seen: unknown[] = [j];
  let total: number | null = null;
  for (let i = 0; i < seen.length && i < 2000; i++) {
    const x = seen[i];
    if (Array.isArray(x)) seen.push(...x);
    else if (x && typeof x === "object") {
      const r = x as Record<string, unknown>;
      const inst = (r.instrument ?? {}) as Record<string, unknown>;
      const sym = String(r.symbol ?? inst.symbol ?? "").toUpperCase();
      const qty = Number(r.quantity ?? r.qty ?? r.shares);
      if (sym && (sym === symbol || sym === symbol.replace(/-USD$/, "")) && Number.isFinite(qty)) total = (total ?? 0) + qty;
      else seen.push(...Object.values(r));
    }
  }
  return total;
}

export type PbToolDeps = { session: PbSession; agent: AgentRecord; cache: Cache; day: string; note(text: string): Promise<void> };

export async function publicTools(d: PbToolDeps): Promise<{ line: string; tools: ExtraTool[] }> {
  const lim = d.agent.pbAccount!;
  const allow = (m: PbMarket) => lim.markets.includes(m);
  const all = await d.session.listTools();
  const by = (name: string) => all.find((t) => t.name === name);
  const reads = readTools(all).filter((t) => !/wait|csv|preflight|setup/.test(t.name));
  const usedKey = `pb-orders:${d.agent.id}:${d.day}`;
  const used = async () => (await d.cache.cacheGet<number>(usedKey)) ?? 0;
  const gate = async () => ((await used()) >= lim.ordersPerDay ? `Today's ${lim.ordersPerDay} Public orders are used up.` : null);
  const counted = async () => d.cache.cacheSet(usedKey, (await used()) + 1, 2 * 86400);

  /** Public's preflight, then the order; any refusal stops it with Public's reason. */
  const send = async (preflight: string, place: string, args: Record<string, unknown>, line: string): Promise<string> => {
    const pre = by(preflight);
    const go = by(place);
    if (!go) return `Not sent: Public's server offers no ${place} tool for this sign-in.`;
    if (pre) {
      try {
        const check = await d.session.call(pre.name, Object.fromEntries(Object.entries(args).filter(([k]) => k in propsOf(pre))));
        if (/"(error|errors)"\s*:|rejected|not allowed|insufficient|cannot be placed/i.test(check)) return `Not sent: Public's preflight refused it: ${check.slice(0, 400)}`;
      } catch (e) {
        return `Not sent: Public's preflight refused it: ${(e as Error).message.slice(0, 300)}`;
      }
    }
    // Counted before it is sent, so an order Public took but didn't confirm in time still counts.
    await counted();
    try {
      const answer = await d.session.call(go.name, args);
      await d.note(line);
      return `${line}\nPublic answered: ${clip(answer).slice(0, 1500)}`;
    } catch (e) {
      return `Not sent: ${(e as Error).message.slice(0, 300)}`;
    }
  };
  const quote = async (symbol: string, type: string) => {
    const q = by("get_quotes");
    if (!q) return 0;
    return priceFor(await d.session.call(q.name, argsFor(q, { symbols: { v: symbol }, instrument_type: { v: type } })).catch(() => ""), symbol) ?? 0;
  };
  const why = (a: Record<string, unknown>) => String(a.reason ?? "").slice(0, 300);

  const passthrough: ExtraTool[] = reads.slice(0, 24).map((t) => ({
    service: SERVICE,
    declaration: { name: `public_${t.name}`.slice(0, 60), description: `Public (your creator's brokerage account, read-only): ${String(t.description ?? t.name.replace(/_/g, " ")).slice(0, 400)}`, parameters: cleanSchema(t.inputSchema) },
    run: async (a) => clip(await d.session.call(t.name, a ?? {}))
  }));

  const markets = (["stocks", "crypto", "options"] as const).filter(allow);
  const order = (side: "BUY" | "SELL"): ExtraTool => ({
    service: SERVICE,
    declaration: {
      name: side === "BUY" ? "public_buy" : "public_sell",
      description:
        side === "BUY"
          ? `Buys in your creator's Public account (${markets.join(", ")}), worth at most $${lim.perOrderUsd}. Stocks and crypto can be bought by dollars; options are bought to open, by contracts. Public checks every order first.`
          : `Sells something your creator's Public account holds (${markets.join(", ")}): options are sold to close. Never sells more than it holds.`,
      parameters: {
        type: "object",
        properties: {
          market: { type: "string", enum: markets },
          symbol: { type: "string", description: "Ticker (AAPL), crypto (BTC), or an option's OCC symbol (AAPL260116C00200000) from the option chain" },
          ...(side === "BUY" ? { dollars: { type: "number", description: "For stocks and crypto at market: how much to spend" } } : {}),
          quantity: { type: "number", description: "Shares, coins or option contracts (each is 100 shares)" },
          order_type: { type: "string", enum: ["market", "limit", "stop", "stop_limit"] },
          limit_price: { type: "number" },
          stop_price: { type: "number" },
          reason: { type: "string" }
        },
        required: ["market", "symbol", "order_type", "reason"]
      }
    },
    run: async (a) => {
      const market = String(a.market ?? "") as PbMarket;
      if (!markets.includes(market as (typeof markets)[number])) return `Your creator allows ${markets.join(", ") || "no buying or selling here"}.`;
      const symbol = String(a.symbol ?? "").trim().toUpperCase().replace(/\s+/g, "");
      if (!(market === "options" ? OSI : market === "crypto" ? CRYPTO : STOCK).test(symbol)) return market === "options" ? "Give the option's OCC symbol, from public_get_option_chain." : "Give a symbol like AAPL or BTC.";
      const type = String(a.order_type ?? "market");
      if (!["market", "limit", "stop", "stop_limit"].includes(type)) return "order_type must be market, limit, stop or stop_limit.";
      const lp = a.limit_price === undefined ? undefined : Number(a.limit_price);
      const sp = a.stop_price === undefined ? undefined : Number(a.stop_price);
      if ((type === "limit" || type === "stop_limit") && !(lp! > 0)) return "A limit order needs limit_price.";
      if ((type === "stop" || type === "stop_limit") && !(sp! > 0)) return "A stop order needs stop_price.";
      const dollars = side === "BUY" && a.dollars !== undefined ? Math.floor(Number(a.dollars) * 100) / 100 : undefined;
      const qty = a.quantity === undefined ? undefined : Number(a.quantity);
      if (dollars !== undefined && (market === "options" || type !== "market")) return "Dollar orders are for stocks and crypto at market; give quantity instead.";
      if (dollars === undefined && !(qty! > 0)) return "Give quantity (or dollars, for stocks and crypto at market).";
      if (market === "options" && !Number.isInteger(qty)) return "Options trade in whole contracts.";
      const no = await gate();
      if (no) return no;
      const instrument = market === "options" ? "OPTION" : market === "crypto" ? "CRYPTO" : "EQUITY";
      const unit = market === "options" ? 100 : 1;

      let value: number;
      if (dollars !== undefined) value = dollars;
      else {
        const price = type === "limit" || type === "stop_limit" ? lp! : type === "stop" ? sp! : await quote(symbol, instrument);
        if (!(price > 0)) return `Not sent: couldn't get a price for ${symbol} from Public.`;
        value = qty! * price * unit;
      }
      if (side === "BUY") {
        if (value > Number(lim.perOrderUsd)) return `Not sent: about $${money(value)}, over the $${lim.perOrderUsd} your creator allows an order.`;
        if (value < PB_MIN_ORDER_USD) return `Not sent: the smallest order is $${PB_MIN_ORDER_USD}.`;
      } else {
        // Sell only what the account holds: nothing is ever sold short.
        const pf = by("get_portfolio");
        const held = pf ? heldIn(await d.session.call(pf.name, {}).catch(() => ""), symbol) : null;
        if (held === null) return `Not sent: couldn't confirm the account holds ${symbol}.`;
        if (!(held >= qty!)) return `Not sent: the account holds ${held} ${symbol}, less than ${qty}.`;
      }
      const go = by("place_order");
      const args = argsFor(go, {
        symbol: { v: symbol },
        instrument_type: { v: instrument },
        order_side: { v: side },
        order_type: { v: type.toUpperCase() },
        time_in_force: { v: "DAY" },
        quantity: { v: qty, kind: "number" },
        amount: { v: dollars !== undefined ? money(dollars) : undefined, kind: "number" },
        limit_price: { v: lp, kind: "number" },
        stop_price: { v: sp, kind: "number" },
        open_close_indicator: { v: market === "options" ? (side === "BUY" ? "OPEN" : "CLOSE") : undefined }
      });
      const what = dollars !== undefined ? `$${money(dollars)} of ${symbol}` : `${qty} ${market === "options" ? `option contract${qty! > 1 ? "s" : ""} ${symbol}` : symbol}`;
      return send("preflight_order", "place_order", args, `Public: ${side === "BUY" ? "bought" : "sold"} ${what}, ${type.replace("_", "-")}${lp ? ` at $${lp}` : ""}${sp ? ` stop $${sp}` : ""}, about $${money(value)}, in its creator's Public account. Reason (its own choice): ${why(a)}`);
    }
  });

  const spread: ExtraTool = {
    service: SERVICE,
    declaration: {
      name: "public_option_spread",
      description: `Opens a call or put debit spread in your creator's Public account (buy one option, sell another of the same expiry), at a net debit limit price. Its most it can lose is what it pays, at most $${lim.perOrderUsd}.`,
      parameters: {
        type: "object",
        properties: {
          kind: { type: "string", enum: ["call_debit", "put_debit"] },
          buy_contract_osi: { type: "string" },
          sell_contract_osi: { type: "string" },
          quantity: { type: "number", description: "Spreads, each on 100 shares" },
          limit_price: { type: "number", description: "Net debit per spread, per share" },
          reason: { type: "string" }
        },
        required: ["kind", "buy_contract_osi", "sell_contract_osi", "quantity", "limit_price", "reason"]
      }
    },
    run: async (a) => {
      const kind = a.kind === "put_debit" ? "put" : a.kind === "call_debit" ? "call" : null;
      if (!kind) return "kind must be call_debit or put_debit.";
      const buy = String(a.buy_contract_osi ?? "").toUpperCase();
      const sell = String(a.sell_contract_osi ?? "").toUpperCase();
      if (!OSI.test(buy) || !OSI.test(sell) || buy === sell) return "Give two different OCC option symbols from public_get_option_chain.";
      const qty = Number(a.quantity);
      const lp = Number(a.limit_price);
      if (!(Number.isInteger(qty) && qty > 0) || !(lp > 0)) return "quantity must be whole spreads and limit_price above 0.";
      const value = qty * lp * 100;
      if (value > Number(lim.perOrderUsd)) return `Not sent: $${money(value)}, over the $${lim.perOrderUsd} your creator allows an order.`;
      const no = await gate();
      if (no) return no;
      const place = `place_${kind}_debit_spread`;
      const args = argsFor(by(place), { buy_contract_osi: { v: buy }, sell_contract_osi: { v: sell }, quantity: { v: qty, kind: "number" }, limit_price: { v: lp, kind: "number" }, time_in_force: { v: "DAY" } });
      return send(`preflight_${kind}_debit_spread`, place, args, `Public: opened ${qty} ${kind} debit spread${qty > 1 ? "s" : ""} (buy ${buy}, sell ${sell}) at $${lp} net, $${money(value)} at most, in its creator's Public account. Reason (its own choice): ${why(a)}`);
    }
  };

  const event: ExtraTool = {
    service: SERVICE,
    declaration: {
      name: "public_buy_event",
      description: `Buys prediction market contracts in your creator's Public account, at a limit price per contract (each pays $1 if it resolves your way). At most $${lim.perOrderUsd} an order. Find contracts with public_get_event_summary and public_get_event_details.`,
      parameters: {
        type: "object",
        properties: { contract_symbol: { type: "string" }, event_symbol: { type: "string" }, quantity: { type: "number" }, limit_price: { type: "number", description: "Dollars per contract, between 0.01 and 0.99" }, reason: { type: "string" } },
        required: ["contract_symbol", "quantity", "limit_price", "reason"]
      }
    },
    run: async (a) => {
      const contract = String(a.contract_symbol ?? "").trim();
      if (!CONTRACT.test(contract)) return "Give the contract's symbol from public_get_event_details.";
      const qty = Number(a.quantity);
      const lp = Number(a.limit_price);
      if (!(Number.isInteger(qty) && qty > 0)) return "quantity must be whole contracts.";
      if (!(lp >= 0.01 && lp <= 0.99)) return "limit_price must be between 0.01 and 0.99 a contract.";
      const value = qty * lp;
      if (value > Number(lim.perOrderUsd)) return `Not sent: $${money(value)}, over the $${lim.perOrderUsd} your creator allows an order.`;
      if (value < PB_MIN_ORDER_USD) return `Not sent: the smallest order is $${PB_MIN_ORDER_USD}.`;
      const no = await gate();
      if (no) return no;
      const ev = a.event_symbol === undefined ? undefined : String(a.event_symbol).trim();
      const args = argsFor(by("buy_event_contract"), { contract_symbol: { v: contract }, quantity: { v: qty, kind: "number" }, limit_price: { v: lp, kind: "number" }, event_symbol: { v: ev && CONTRACT.test(ev) ? ev : undefined } });
      return send("preflight_buy_event_contract", "buy_event_contract", args, `Public: bought ${qty} prediction market contract${qty > 1 ? "s" : ""} ${contract} at $${lp}, $${money(value)} at most, in its creator's Public account. Reason (its own choice): ${why(a)}`);
    }
  };

  const tools = [...passthrough, ...(markets.length ? [order("BUY"), order("SELL")] : []), ...(allow("options") ? [spread] : []), ...(allow("events") ? [event] : [])];
  const names = lim.markets.map((m) => ({ stocks: "stocks and ETFs", crypto: "crypto", options: "options (bought to open, debit spreads)", events: "prediction markets" })[m]);
  const line = `Public: your creator connected their Public brokerage account and lets you trade ${names.join(", ")}: up to $${lim.perOrderUsd} an order, ${lim.ordersPerDay} order${lim.ordersPerDay > 1 ? "s" : ""} a day. Read it with the public_* tools; Public checks every order before it is placed. No short selling.`;
  return { line, tools };
}
