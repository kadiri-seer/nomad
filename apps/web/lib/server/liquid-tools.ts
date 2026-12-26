/**
 * The tools an agent with its own instructions gets for its creator's Liquid account (Co-Invest Computer).
 *
 * Liquid publishes no fixed tool list: its server advertises them when Nomad connects. So Nomad offers Liquid's
 * read-only tools as they are (market research, prices, funding, positioning, news, portfolio), named liquid_<name>,
 * and sends orders only through its own three tools, mapped onto Liquid's at run time from their input schemas:
 *
 * - liquid_open: opens a long or short perpetual position, at market, with at most the creator's dollars an order and
 *   leverage, and an optional stop loss and take profit (Liquid itself refuses a stop loss past liquidation).
 * - liquid_close: closes one position.
 * - liquid_cancel: cancels one open order.
 *
 * When an input Liquid's tool needs can't be filled for certain (for example a size in coins rather than dollars),
 * nothing is sent. Every order counts against the creator's orders a day before it is sent, and is written to the
 * agent's moves with its reason. A short on a stock the agent holds as a token on Robinhood Chain is written as a
 * hedge. Liquid's sign-in can't move money in or out of the account. Liquid has not reviewed this integration.
 */
import type { AgentRecord } from "../agents/shared";
import { LQ_MIN_ORDER_USD } from "../liquid/shared";
import type { ExtraTool } from "./agent-tools";
import { cleanSchema, readTools } from "./ibkr-tools";
import type { McpTool } from "./mcp";
import type { LqSession } from "./liquid-account";

const SERVICE = "Liquid";
type Cache = { cacheGet<T>(key: string): Promise<T | null>; cacheSet(key: string, value: unknown, ttlSeconds: number): Promise<void> };
type Prop = { type?: unknown; enum?: unknown[]; description?: unknown };
type Props = Record<string, Prop>;

const ANSWER_MAX = 6000;
const SYMBOL = /^[A-Za-z0-9][A-Za-z0-9.:/_-]{0,29}$/;
const ORDER_ID = /^[A-Za-z0-9_:-]{1,100}$/;
const clip = (s: string) => (s.length > ANSWER_MAX ? `${s.slice(0, ANSWER_MAX)}...` : s);
const money = (n: number) => n.toFixed(2);

/** Words that mark a tool that changes something, or a setting Nomad leaves to the creator. */
const CHANGES = /order|trade|cancel|close|open|place|submit|execute|propose|confirm|buy|sell|long|short|leverage|margin|tp_?sl|take_profit|stop_loss|twap|transfer|withdraw|deposit|convert|bridge|set_|update|modify|toggle|enable|disable|reset|automat|paper|mode|link|referral|alert|watch/i;

/** Liquid's tools that only read, named however Liquid names them. */
export function lqReads(all: McpTool[]): McpTool[] {
  const known = new Set(readTools(all).map((t) => t.name));
  return all.filter((t) => /^[a-z][a-z0-9_]{2,48}$/.test(t.name) && !t.annotations?.destructiveHint && t.annotations?.readOnlyHint !== false && (known.has(t.name) || t.annotations?.readOnlyHint === true || !CHANGES.test(t.name)) && !/automat|paper|mode|referral|deposit|convert|link/i.test(t.name));
}

const propsOf = (t: McpTool | undefined): Props => (((t?.inputSchema ?? {}) as { properties?: Props }).properties ?? {});
const requiredOf = (t: McpTool | undefined): string[] => {
  const r = ((t?.inputSchema ?? {}) as { required?: unknown }).required;
  return Array.isArray(r) ? r.filter((x): x is string => typeof x === "string") : [];
};
const writes = (all: McpTool[]) => all.filter((t) => !lqReads(all).some((r) => r.name === t.name) && !/batch|basket|bulk|all|prediction|event|outcome|option|spot|twap|paper|automat/i.test(t.name));

/** Liquid's tool for opening one perp position, if this sign-in has one. */
export function openTool(all: McpTool[]): McpTool | undefined {
  const c = writes(all).filter((t) => !/cancel|close|modify|edit|amend|leverage|tp|sl|stop|take_profit|propose|preview|quote|confirm/i.test(t.name) && /(place|open|submit|create|execute|new)|^(trade|order)s?$/i.test(t.name));
  const score = (t: McpTool) => {
    const p = Object.keys(propsOf(t)).join(" ");
    return (/symbol|market|ticker|coin|asset/i.test(p) ? 2 : 0) + (/side|direction|is_long|is_buy/i.test(p) ? 2 : 0) + (/order|trade|position/i.test(t.name) ? 1 : 0);
  };
  return c.sort((a, b) => score(b) - score(a))[0];
}
export const closeTool = (all: McpTool[]) => writes(all).find((t) => /close/i.test(t.name) && !/order/i.test(t.name.replace(/close_?position/i, ""))) ?? writes(all).find((t) => /close/i.test(t.name));
export const cancelTool = (all: McpTool[]) => writes(all).find((t) => /cancel/i.test(t.name));

const pick = (p: Props, names: string[]) => names.find((n) => n in p) ?? Object.keys(p).find((k) => names.some((n) => k.toLowerCase() === n.toLowerCase()));
const text = (x: Prop | undefined) => String(x?.description ?? "").toLowerCase();
const types = (x: Prop | undefined) => (Array.isArray(x?.type) ? (x!.type as unknown[]) : [x?.type]);
/** One value as the input takes it: the allowed value matching ours, a number when it wants a number. */
function fit(x: Prop | undefined, v: string | number | boolean): unknown {
  if (Array.isArray(x?.enum)) return x!.enum.find((e) => String(e).toLowerCase() === String(v).toLowerCase()) ?? undefined;
  const t = types(x);
  if (typeof v === "number" && t.includes("string") && !t.includes("number") && !t.includes("integer")) return String(v);
  if (typeof v === "string" && (t.includes("number") || t.includes("integer")) && !Number.isNaN(Number(v))) return Number(v);
  return v;
}

export type OpenOrder = { symbol: string; direction: "long" | "short"; usd: number; leverage: number; stopLoss?: number; takeProfit?: number; reason: string };

/**
 * Liquid's inputs for one order, or what could not be filled. Sizes are taken only in dollars: as collateral (the
 * creator's dollars an order) or as notional (collateral times leverage), by the input's name or description.
 */
export function openArgs(t: McpTool, o: OpenOrder): { args: Record<string, unknown> } | { missing: string } {
  const p = propsOf(t);
  const out: Record<string, unknown> = {};
  const put = (names: string[], v: string | number | boolean | undefined) => {
    const k = pick(p, names);
    if (k === undefined || v === undefined) return k;
    const val = fit(p[k], v);
    if (val !== undefined) out[k] = val;
    return k;
  };
  put(["symbol", "market", "ticker", "coin", "asset", "instrument", "pair"], o.symbol);
  // The side, as a word Liquid takes (long/short or buy/sell) or as a flag.
  const sideKey = pick(p, ["side", "direction", "position_side", "order_side"]);
  if (sideKey) {
    const want = [o.direction, o.direction === "long" ? "buy" : "sell", o.direction.toUpperCase()];
    for (const w of want) {
      const v = fit(p[sideKey], w);
      if (v !== undefined) {
        out[sideKey] = v;
        break;
      }
    }
  } else {
    const flag = pick(p, ["is_long", "isLong", "is_buy", "isBuy", "long", "buy"]);
    if (flag) out[flag] = o.direction === "long";
  }
  // The size, only in dollars.
  const notional = pick(p, ["notional_usd", "notional", "size_usd", "position_usd", "usd_notional"]);
  const collateral = pick(p, ["collateral_usd", "collateral", "margin_usd", "margin", "usd", "amount_usd", "usd_amount", "amount"]);
  const loose = pick(p, ["size", "quantity", "qty"]);
  const usdLike = (k: string) => /usd|dollar|\$|collateral|margin|notional/.test(`${k.toLowerCase()} ${text(p[k])}`) && !/coin|contract|unit|share|token amount|base asset/.test(text(p[k]));
  if (notional && usdLike(notional) && !/collateral|margin/.test(text(p[notional]))) out[notional] = fit(p[notional], Number(money(o.usd * o.leverage)));
  else if (collateral && usdLike(collateral)) out[collateral] = fit(p[collateral], Number(money(o.usd)));
  else if (loose && usdLike(loose)) out[loose] = fit(p[loose], Number(money(/notional|position size/.test(text(p[loose])) ? o.usd * o.leverage : o.usd)));
  put(["leverage", "multiplier", "lev"], o.leverage);
  put(["order_type", "type", "orderType"], "market");
  put(["stop_loss", "stop_loss_price", "sl", "sl_price", "stopLoss", "stopLossPrice"], o.stopLoss);
  put(["take_profit", "take_profit_price", "tp", "tp_price", "takeProfit", "takeProfitPrice"], o.takeProfit);
  put(["reason", "rationale", "note", "thesis"], o.reason);
  const missing = requiredOf(t).filter((k) => !(k in out));
  return missing.length ? { missing: missing.join(", ") } : { args: out };
}

export type LqToolDeps = {
  session: LqSession;
  agent: AgentRecord;
  cache: Cache;
  day: string;
  /** Stock tokens it holds on Robinhood Chain, by ticker, so a short on the same stock is written as a hedge. */
  held: string[];
  note(text: string): Promise<void>;
};

/** A ticker without the market's dressing: TSLA from TSLA-PERP, TSLA/USD, tsla. */
export const ticker = (s: string) => s.toUpperCase().replace(/^(XYZ|HL|PERP)[:_-]/, "").replace(/[-/_:](PERP|USD|USDC|USDT|USDG)$/, "").replace(/(PERP)$/, "");

export async function liquidTools(d: LqToolDeps): Promise<{ line: string; tools: ExtraTool[] }> {
  const lim = d.agent.lqAccount!;
  const all = await d.session.listTools();
  const reads = lqReads(all);
  const open = openTool(all);
  const close = closeTool(all);
  const cancel = cancelTool(all);
  const usedKey = `lq-orders:${d.agent.id}:${d.day}`;
  const used = async () => (await d.cache.cacheGet<number>(usedKey)) ?? 0;
  const gate = async () => ((await used()) >= lim.ordersPerDay ? `Today's ${lim.ordersPerDay} Liquid orders are used up.` : null);
  const counted = async () => d.cache.cacheSet(usedKey, (await used()) + 1, 2 * 86400);
  const why = (a: Record<string, unknown>) => String(a.reason ?? "").replace(/\s+/g, " ").slice(0, 300);
  const held = new Set(d.held.map(ticker));

  /** Sends one order, counted first so one Liquid took but didn't confirm in time still counts. */
  const send = async (t: McpTool, args: Record<string, unknown>, line: string, count = true): Promise<string> => {
    if (count) await counted();
    try {
      const answer = await d.session.call(t.name, args);
      if (/"(error|errors)"\s*:|rejected|refused|insufficient|not allowed|invalid/i.test(answer) && !/"(error|errors)"\s*:\s*(null|\[\])/.test(answer)) return `Liquid did not take it: ${clip(answer).slice(0, 600)}`;
      await d.note(line);
      return `${line}\nLiquid answered: ${clip(answer).slice(0, 1500)}`;
    } catch (e) {
      return `Not sent: ${(e as Error).message.slice(0, 300)}`;
    }
  };

  const passthrough: ExtraTool[] = reads.slice(0, 24).map((t) => ({
    service: SERVICE,
    declaration: { name: `liquid_${t.name}`.slice(0, 60), description: `Liquid (your creator's account, read-only): ${String(t.description ?? t.name.replace(/_/g, " ")).slice(0, 400)}`, parameters: cleanSchema(t.inputSchema) },
    run: async (a) => clip(await d.session.call(t.name, a ?? {}))
  }));

  const openOne: ExtraTool = {
    service: SERVICE,
    declaration: {
      name: "liquid_open",
      description: `Opens a long or short perpetual position in your creator's Liquid account, at market: crypto, US stocks, commodities, FX, indices or pre-IPO names. Uses $${LQ_MIN_ORDER_USD} to $${lim.perOrderUsd} of collateral, at up to ${lim.maxLeverage}x. To hedge a stock token you hold on Robinhood Chain, short the same stock here, and close it when the risk passes. Look markets up with the liquid_* tools first.`,
      parameters: {
        type: "object",
        properties: {
          symbol: { type: "string", description: "The market as Liquid names it, e.g. TSLA or BTC" },
          direction: { type: "string", enum: ["long", "short"] },
          usd: { type: "number", description: "Collateral in dollars" },
          leverage: { type: "number", description: `1 to ${lim.maxLeverage}` },
          stop_loss_price: { type: "number" },
          take_profit_price: { type: "number" },
          reason: { type: "string" }
        },
        required: ["symbol", "direction", "usd", "reason"]
      }
    },
    run: async (a) => {
      if (!open) return "Not sent: Liquid's server offers no tool for opening a position to this sign-in.";
      const symbol = String(a.symbol ?? "").trim();
      if (!SYMBOL.test(symbol)) return "Give the market's symbol, e.g. TSLA or BTC.";
      const direction = a.direction === "short" ? "short" : a.direction === "long" ? "long" : null;
      if (!direction) return "direction must be long or short.";
      const usd = Math.floor(Number(a.usd) * 100) / 100;
      if (!(usd >= LQ_MIN_ORDER_USD)) return `Not sent: Liquid's smallest order is $${LQ_MIN_ORDER_USD} of collateral.`;
      if (usd > Number(lim.perOrderUsd)) return `Not sent: $${money(usd)}, over the $${lim.perOrderUsd} your creator allows an order.`;
      const leverage = a.leverage === undefined ? 1 : Number(a.leverage);
      if (!(Number.isInteger(leverage) && leverage >= 1)) return "leverage must be a whole number, 1 or more.";
      if (leverage > lim.maxLeverage) return `Not sent: ${leverage}x, over the ${lim.maxLeverage}x your creator allows.`;
      const sl = a.stop_loss_price === undefined ? undefined : Number(a.stop_loss_price);
      const tp = a.take_profit_price === undefined ? undefined : Number(a.take_profit_price);
      if ((sl !== undefined && !(sl > 0)) || (tp !== undefined && !(tp > 0))) return "Prices must be above 0.";
      const no = await gate();
      if (no) return no;
      const mapped = openArgs(open, { symbol, direction, usd, leverage, stopLoss: sl, takeProfit: tp, reason: why(a) });
      if ("missing" in mapped) return `Not sent: Liquid's ${open.name} needs ${mapped.missing}, which Nomad can't fill for certain.`;
      const hedge = direction === "short" && held.has(ticker(symbol));
      const what = `a $${money(usd)} ${direction} on ${symbol} at ${leverage}x${sl ? `, stop loss $${sl}` : ""}${tp ? `, take profit $${tp}` : ""}`;
      return send(open, mapped.args, `Liquid: opened ${what}${hedge ? `, hedging its ${ticker(symbol)} on Robinhood Chain` : ""}, in its creator's Liquid account. Reason (its own choice): ${why(a)}`);
    }
  };

  const closeOne: ExtraTool = {
    service: SERVICE,
    declaration: {
      name: "liquid_close",
      description: "Closes one position in your creator's Liquid account, at market. Use it when a hedge's risk has passed or a trade's reason no longer holds.",
      parameters: { type: "object", properties: { symbol: { type: "string" }, reason: { type: "string" } }, required: ["symbol", "reason"] }
    },
    run: async (a) => {
      if (!close) return "Not sent: Liquid's server offers no tool for closing a position to this sign-in.";
      const symbol = String(a.symbol ?? "").trim();
      if (!SYMBOL.test(symbol)) return "Give the position's symbol.";
      const p = propsOf(close);
      const args: Record<string, unknown> = {};
      const k = pick(p, ["symbol", "market", "ticker", "coin", "asset", "instrument", "pair"]);
      if (k) args[k] = fit(p[k], symbol);
      const r = pick(p, ["reason", "rationale", "note"]);
      if (r) args[r] = why(a);
      const missing = requiredOf(close).filter((x) => !(x in args));
      if (missing.length) return `Not sent: Liquid's ${close.name} needs ${missing.join(", ")}, which Nomad can't fill for certain.`;
      // Closing only lowers risk, so it is never held back by the orders a day.
      return send(close, args, `Liquid: closed its ${symbol} position in its creator's Liquid account. Reason (its own choice): ${why(a)}`, false);
    }
  };

  const cancelOne: ExtraTool = {
    service: SERVICE,
    declaration: { name: "liquid_cancel", description: "Cancels one open order in your creator's Liquid account, by its id.", parameters: { type: "object", properties: { order_id: { type: "string" }, reason: { type: "string" } }, required: ["order_id", "reason"] } },
    run: async (a) => {
      if (!cancel) return "Not sent: Liquid's server offers no tool for cancelling an order to this sign-in.";
      const id = String(a.order_id ?? "").trim();
      if (!ORDER_ID.test(id)) return "Give the order's id.";
      const p = propsOf(cancel);
      const k = pick(p, ["order_id", "orderId", "id", "oid", "order_ids"]);
      if (!k) return `Not sent: Liquid's ${cancel.name} takes no order id Nomad recognises.`;
      const args: Record<string, unknown> = { [k]: types(p[k]).includes("array") ? [id] : fit(p[k], id) };
      const missing = requiredOf(cancel).filter((x) => !(x in args));
      if (missing.length) return `Not sent: Liquid's ${cancel.name} needs ${missing.join(", ")}, which Nomad can't fill for certain.`;
      try {
        const answer = await d.session.call(cancel.name, args);
        await d.note(`Liquid: cancelled order ${id} in its creator's Liquid account. Reason (its own choice): ${why(a)}`);
        return `Liquid answered: ${clip(answer).slice(0, 1000)}`;
      } catch (e) {
        return `Not cancelled: ${(e as Error).message.slice(0, 300)}`;
      }
    }
  };

  const tools = [...passthrough, openOne, closeOne, cancelOne];
  const hedgeable = [...held].slice(0, 8);
  const line = [
    `Liquid: your creator connected their Liquid account and lets you trade perpetual futures there, long or short: $${LQ_MIN_ORDER_USD} to $${lim.perOrderUsd} of collateral an order, up to ${lim.maxLeverage}x, ${lim.ordersPerDay} new position${lim.ordersPerDay > 1 ? "s" : ""} a day. Closing is always allowed.`,
    hedgeable.length ? `You hold ${hedgeable.join(", ")} as tokens on Robinhood Chain: when your research shows a real risk to one, you can hedge it with a short on the same stock here instead of selling, and close the short when the risk passes.` : "",
    "Read markets and the account with the liquid_* tools; use a stop loss on leveraged positions."
  ]
    .filter(Boolean)
    .join(" ");
  return { line, tools };
}
