/**
 * The tools an agent with its own instructions gets for its creator's Interactive Brokers account.
 *
 * IBKR publishes no tool list for its MCP server, and shows it only after sign-in, so Nomad reads it each run:
 *
 * - IBKR's read-only tools (account, positions, quotes, history, orders, contract search) are offered as they are,
 *   named ibkr_<IBKR's name>, with their inputs cleaned to plain JSON Schema.
 * - Orders go only through Nomad's own ibkr_buy and ibkr_sell. In "suggest" mode they save an AI Instruction that the
 *   creator approves on an IBKR platform; in "trade" mode they place the order in the creator's AI Partition. Each is
 *   priced before it is sent and stays within the creator's limits (the most one order may use, orders a day,
 *   equity options only when allowed), and is written to the agent's moves with its reason.
 *
 * Nomad's fields are mapped onto IBKR's own inputs by name and allowed values. When IBKR's tool wants something Nomad
 * can't fill, nothing is sent and the agent is told why. IBKR's own guardrails (Maximum Order Value, Order Rate Limit,
 * Minimum Net Liquidation Value) apply on top, and IBKR gives agents no way to move money.
 */
import type { AgentRecord } from "../agents/shared";
import { IB_MIN_ORDER_USD } from "../ibkr/shared";
import type { ExtraTool } from "./agent-tools";
import type { IbSession } from "./ibkr-account";
import type { McpTool } from "./mcp";

const SERVICE = "Interactive Brokers";
type Cache = { cacheGet<T>(key: string): Promise<T | null>; cacheSet(key: string, value: unknown, ttlSeconds: number): Promise<void> };

const SYMBOL = /^[A-Z][A-Z0-9.]{0,9}$/;
const ANSWER_MAX = 6000;
const money = (n: number) => n.toFixed(2);

// ---- IBKR's own tools -------------------------------------------------------------------------------------------

/** Words that mark a tool that changes something, wherever they sit in its name. */
const WRITES = /order|instruction|cancel|modify|replace|amend|transfer|withdraw|deposit|setting|alert|buy|sell|place|submit|stage|create|flatten|short|trade|close|exercise|wait/i;
/**
 * A broker's read-only tools, offered as they are: named get_, list_, search_ or find_, or marked read-only by the
 * broker, and in either case with no word in the name that changes something (get_ and list_ may name orders: they
 * read them).
 */
export function readTools(all: McpTool[]): McpTool[] {
  return all.filter((t) => {
    if (!/^[a-z][a-z0-9_]{2,48}$/.test(t.name) || t.annotations?.destructiveHint) return false;
    const reads = /^(get|list)_/.test(t.name);
    if (!(reads || /^(search|find)_/.test(t.name) || t.annotations?.readOnlyHint === true)) return false;
    const rest = reads ? t.name.replace(/^(get|list)_/, "").replace(/order_instructions?|orders?|trades?/g, "") : t.name;
    return !WRITES.test(rest);
  });
}

/** IBKR's tool that saves an AI Instruction (suggest) or places an order (trade), if this sign-in has one. */
export function orderTool(all: McpTool[], mode: "suggest" | "trade"): McpTool | undefined {
  const writes = all.filter((t) => !/^(get|list|search|find)_/.test(t.name) && !/cancel|modify|amend|delete/i.test(t.name));
  if (mode === "suggest") return writes.find((t) => /instruction/i.test(t.name) && /create|stage|add|place|submit|new|save|prepare/i.test(t.name)) ?? writes.find((t) => /instruction/i.test(t.name));
  return writes.find((t) => !/instruction|preview|whatif|what_if/i.test(t.name) && /(place|submit|create|new)_?(an_)?orders?$|^(place|submit)_/i.test(t.name));
}

const KEEP = new Set(["type", "description", "properties", "required", "enum", "items", "format", "minimum", "maximum"]);
/** A tool's inputs as plain JSON Schema the model takes: types, descriptions, required fields and allowed values. */
export function cleanSchema(s: unknown, depth = 0): Record<string, unknown> {
  if (!s || typeof s !== "object" || depth > 5) return { type: "object", properties: {} };
  const src = s as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  let type = src.type;
  if (Array.isArray(type)) type = type.find((t) => t !== "null") ?? "string";
  if (!type && Array.isArray(src.anyOf ?? src.oneOf)) {
    const first = ((src.anyOf ?? src.oneOf) as Record<string, unknown>[]).find((x) => x && x.type !== "null");
    return { ...cleanSchema(first, depth + 1), ...(typeof src.description === "string" ? { description: src.description.slice(0, 300) } : {}) };
  }
  for (const [k, v] of Object.entries(src)) {
    if (!KEEP.has(k)) continue;
    if (k === "properties" && v && typeof v === "object") out.properties = Object.fromEntries(Object.entries(v as Record<string, unknown>).slice(0, 30).map(([p, ps]) => [p, cleanSchema(ps, depth + 1)]));
    else if (k === "items") out.items = cleanSchema(v, depth + 1);
    else if (k === "description" && typeof v === "string") out.description = v.slice(0, 300);
    else if (k === "required" && Array.isArray(v)) out.required = v.filter((x) => typeof x === "string");
    else if (k === "enum" && Array.isArray(v)) out.enum = v.slice(0, 40);
    else out[k] = v;
  }
  out.type = typeof type === "string" ? type : out.properties ? "object" : "string";
  if (out.type === "object" && !out.properties) out.properties = {};
  return out;
}

// ---- Mapping Nomad's order onto IBKR's inputs ---------------------------------------------------------------------

export type IbOrder = {
  symbol: string;
  conid?: string;
  side: "BUY" | "SELL";
  quantity: string;
  orderType: "market" | "limit" | "stop" | "stop_limit";
  limitPrice?: string;
  stopPrice?: string;
  secType: "STK" | "OPT";
  clientId: string;
};

/** For each of Nomad's fields: the names IBKR's tool may use for it, and the values it may take. */
const FIELDS: { key: keyof IbOrder | "tif"; names: string[]; values?: (o: IbOrder) => string[]; optional?: boolean }[] = [
  { key: "symbol", names: ["symbol", "ticker", "underlying", "underlying_symbol"], optional: true },
  { key: "conid", names: ["conid", "con_id", "contract_id", "contractId", "conId"], optional: true },
  { key: "side", names: ["side", "action", "order_side", "orderSide", "direction"], values: (o) => (o.side === "BUY" ? ["BUY", "buy", "Buy", "B"] : ["SELL", "sell", "Sell", "S"]) },
  { key: "quantity", names: ["quantity", "qty", "total_quantity", "totalQuantity", "size", "shares"] },
  {
    key: "orderType",
    names: ["order_type", "orderType", "type", "ordertype"],
    values: (o) =>
      ({
        market: ["MKT", "MARKET", "market", "Market"],
        limit: ["LMT", "LIMIT", "limit", "Limit"],
        stop: ["STP", "STOP", "stop", "Stop"],
        stop_limit: ["STP_LMT", "STP LMT", "STOP_LIMIT", "STOPLIMIT", "stop_limit", "StopLimit"]
      })[o.orderType]
  },
  { key: "limitPrice", names: ["limit_price", "limitPrice", "price", "lmt_price", "lmtPrice"], optional: true },
  { key: "stopPrice", names: ["stop_price", "stopPrice", "aux_price", "auxPrice", "trigger_price"], optional: true },
  { key: "secType", names: ["sec_type", "secType", "security_type", "asset_class", "assetClass", "instrument_type"], values: (o) => (o.secType === "OPT" ? ["OPT", "OPTION", "option", "Option"] : ["STK", "STOCK", "stock", "Stock", "EQUITY"]), optional: true },
  { key: "tif", names: ["tif", "time_in_force", "timeInForce"], values: () => ["DAY", "Day", "day"], optional: true },
  { key: "clientId", names: ["client_order_id", "clientOrderId", "cOID", "coid", "customer_order_id"], optional: true }
];

const NUMERIC = new Set(["quantity", "limitPrice", "stopPrice"]);

/** Nomad's order in IBKR's tool's own inputs, or which input it couldn't fill (then nothing is sent). */
export function mapOrder(tool: McpTool, o: IbOrder): Record<string, unknown> | { missing: string } {
  const schema = (tool.inputSchema ?? {}) as { properties?: Record<string, { type?: unknown; enum?: unknown[] }>; required?: string[] };
  const props = schema.properties ?? {};
  const out: Record<string, unknown> = {};
  const value = (o as unknown as Record<string, string | undefined>);
  for (const f of FIELDS) {
    const raw = f.key === "tif" ? "DAY" : value[f.key];
    if (raw === undefined) continue;
    const name = f.names.find((n) => n in props);
    if (!name) {
      if (f.optional) continue;
      return { missing: f.key };
    }
    const p = props[name] ?? {};
    let v: unknown = raw;
    if (f.values) {
      const wanted = f.values(o);
      if (Array.isArray(p.enum)) {
        const hit = wanted.find((w) => (p.enum as unknown[]).some((e) => String(e) === w)) ?? wanted.find((w) => (p.enum as unknown[]).some((e) => String(e).toLowerCase() === w.toLowerCase()));
        if (!hit) {
          if (f.optional) continue;
          return { missing: f.key };
        }
        v = (p.enum as unknown[]).find((e) => String(e).toLowerCase() === hit.toLowerCase());
      } else v = wanted[0];
    }
    const t = Array.isArray(p.type) ? p.type : [p.type];
    if ((NUMERIC.has(f.key) || f.key === "conid") && (t.includes("number") || t.includes("integer"))) v = Number(v);
    out[name] = v;
  }
  if (!FIELDS[0].names.some((n) => n in out) && !FIELDS[1].names.some((n) => n in out)) return { missing: "symbol" };
  const unmet = (schema.required ?? []).filter((r) => !(r in out));
  if (unmet.length) return { missing: unmet[0] };
  return out;
}

/** The inputs naming one contract on one of IBKR's read tools (a snapshot): its ticker, its conid, or both. */
export function contractArgs(tool: McpTool, symbol: string, conid?: string): Record<string, unknown> {
  const props = ((tool.inputSchema ?? {}) as { properties?: Record<string, { type?: unknown }> }).properties ?? {};
  const out: Record<string, unknown> = {};
  const sym = FIELDS[0].names.find((n) => n in props) ?? (props.symbols ? "symbols" : props.tickers ? "tickers" : undefined);
  const con = FIELDS[1].names.find((n) => n in props) ?? (props.conids ? "conids" : undefined);
  const typed = (name: string, v: string) => {
    const t = props[name]?.type;
    if (t === "array") return [v];
    return t === "number" || t === "integer" ? Number(v) : v;
  };
  if (conid && con) out[con] = typed(con, conid);
  if (sym && (!conid || !con)) out[sym] = typed(sym, symbol);
  if (!Object.keys(out).length) out.symbol = symbol;
  return out;
}

// ---- Prices -------------------------------------------------------------------------------------------------------

const PRICE_KEYS = ["last", "last_price", "lastPrice", "price", "mark", "mark_price", "markPrice", "close", "close_price", "previous_close", "31"];
/** The first sensible price in one of IBKR's answers (a snapshot), or null. */
export function priceIn(text: string): number | null {
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    const m = text.match(/(?:last|price|mark)[^0-9-]{0,12}(\d+(?:\.\d+)?)/i);
    return m ? Number(m[1]) : null;
  }
  const seen: unknown[] = [j];
  for (let i = 0; i < seen.length && i < 500; i++) {
    const x = seen[i];
    if (Array.isArray(x)) seen.push(...x);
    else if (x && typeof x === "object") {
      const r = x as Record<string, unknown>;
      for (const k of PRICE_KEYS) {
        const n = Number(String(r[k] ?? "").replace(/^[A-Za-z]/, ""));
        if (r[k] !== undefined && Number.isFinite(n) && n > 0) return n;
      }
      const bid = Number(r.bid ?? r.bid_price), ask = Number(r.ask ?? r.ask_price);
      if (bid > 0 && ask > 0) return (bid + ask) / 2;
      seen.push(...Object.values(r));
    }
  }
  return null;
}

const clip = (s: string) => (s.length > ANSWER_MAX ? `${s.slice(0, ANSWER_MAX)}...` : s);

/**
 * The price of one symbol in a broker's answer: from the entry naming that symbol (or contract id) when the answer
 * names any, so a price of something else is never used; from the answer as a whole only when it names nothing.
 */
export function priceFor(text: string, symbol: string, conid?: string): number | null {
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    return new RegExp(`\\b${symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(text) || !/[A-Z]{2,}/.test(text) ? priceIn(text) : null;
  }
  const seen: unknown[] = [j];
  let named = false;
  for (let i = 0; i < seen.length && i < 2000; i++) {
    const x = seen[i];
    if (Array.isArray(x)) seen.push(...x);
    else if (x && typeof x === "object") {
      const r = x as Record<string, unknown>;
      const inst = (r.instrument ?? {}) as Record<string, unknown>;
      const sym = r.symbol ?? r.ticker ?? inst.symbol;
      const con = r.conid ?? r.con_id ?? r.contract_id ?? r.conId;
      if (sym !== undefined || con !== undefined) {
        named = true;
        const hit = (sym !== undefined && String(sym).toUpperCase() === symbol.toUpperCase()) || (conid !== undefined && con !== undefined && String(con) === conid);
        if (hit) return priceIn(JSON.stringify(r));
        continue;
      }
      for (const [k, v] of Object.entries(r)) {
        if (k.toUpperCase() === symbol.toUpperCase() || (conid && k === conid)) {
          named = true;
          return priceIn(JSON.stringify(v));
        }
        seen.push(v);
      }
    }
  }
  return named ? null : priceIn(text);
}

// ---- The agent's tools --------------------------------------------------------------------------------------------

export type IbToolDeps = { session: IbSession; agent: AgentRecord; cache: Cache; day: string; note(text: string): Promise<void>; clientId(): string };

export async function ibkrTools(d: IbToolDeps): Promise<{ line: string; tools: ExtraTool[] }> {
  const lim = d.agent.ibAccount!;
  const all = await d.session.listTools();
  const reads = readTools(all);
  const write = orderTool(all, lim.mode);
  const snapshot = all.find((t) => /price_snapshot|snapshot|quote/i.test(t.name) && reads.includes(t));
  const usedKey = `ib-orders:${d.agent.id}:${d.day}`;
  const used = async () => (await d.cache.cacheGet<number>(usedKey)) ?? 0;

  const passthrough: ExtraTool[] = reads.slice(0, 20).map((t) => ({
    service: SERVICE,
    declaration: { name: `ibkr_${t.name}`.slice(0, 60), description: `Interactive Brokers (your creator's account, read-only): ${String(t.description ?? t.name.replace(/_/g, " ")).slice(0, 400)}`, parameters: cleanSchema(t.inputSchema) },
    run: async (a) => clip(await d.session.call(t.name, a ?? {}))
  }));

  const verb = lim.mode === "trade" ? "Places" : "Saves, for your creator to approve in IBKR,";
  const order = (side: "BUY" | "SELL"): ExtraTool => ({
    service: SERVICE,
    declaration: {
      name: side === "BUY" ? "ibkr_buy" : "ibkr_sell",
      description: `${verb} a ${side === "BUY" ? "buy" : "sell"} order for a US-listed stock or ETF${lim.options ? " or an equity option (give its conid from IBKR's contract search)" : ""} in your creator's Interactive Brokers ${lim.mode === "trade" ? "AI Partition" : "account"}, worth at most $${lim.perOrderUsd}. Cash only: no margin or short selling.`,
      parameters: {
        type: "object",
        properties: {
          symbol: { type: "string", description: "Ticker, e.g. AAPL" },
          conid: { type: "string", description: "IBKR's contract id, from its contract search (needed for options)" },
          quantity: { type: "number", description: lim.options ? "Shares, or option contracts (each is 100 shares)" : "Whole shares" },
          order_type: { type: "string", enum: ["market", "limit", "stop", "stop_limit"] },
          limit_price: { type: "number" },
          stop_price: { type: "number" },
          ...(lim.options ? { option: { type: "boolean", description: "true when conid is an equity option" } } : {}),
          reason: { type: "string" }
        },
        required: ["symbol", "quantity", "order_type", "reason"]
      }
    },
    run: async (a) => {
      const symbol = String(a.symbol ?? "").trim().toUpperCase();
      if (!SYMBOL.test(symbol)) return "Give a ticker like AAPL.";
      const isOption = a.option === true;
      // A contract id is taken for options only, so a stock order can't name an option's contract and be priced as a share.
      const conid = !isOption || a.conid === undefined || a.conid === "" ? undefined : String(a.conid).trim();
      if (conid !== undefined && !/^\d{1,12}$/.test(conid)) return "conid must be IBKR's numeric contract id.";
      if (isOption && !lim.options) return "Your creator hasn't allowed options.";
      if (isOption && !conid) return "Options need the contract's conid from IBKR's contract search.";
      const qty = Number(a.quantity);
      if (!(Number.isInteger(qty) && qty > 0 && qty <= 100_000)) return "quantity must be a whole number above 0 (no fractional shares).";
      const type = String(a.order_type ?? "market") as IbOrder["orderType"];
      if (!["market", "limit", "stop", "stop_limit"].includes(type)) return "order_type must be market, limit, stop or stop_limit.";
      if (lim.mode === "suggest" && type !== "market" && type !== "limit") return "AI Instructions take market or limit orders only.";
      const lp = a.limit_price === undefined ? undefined : Number(a.limit_price);
      const sp = a.stop_price === undefined ? undefined : Number(a.stop_price);
      if ((type === "limit" || type === "stop_limit") && !(lp && lp > 0)) return "A limit order needs limit_price.";
      if ((type === "stop" || type === "stop_limit") && !(sp && sp > 0)) return "A stop order needs stop_price.";
      if ((await used()) >= lim.ordersPerDay) return `Today's ${lim.ordersPerDay} IBKR orders are used up.`;
      if (!write) return `Not sent: IBKR's server offers no ${lim.mode === "trade" ? "order" : "AI Instruction"} tool for this sign-in.${lim.mode === "trade" ? " The account may not be approved for IBKR Autonomous Trading yet; your creator can switch you to suggest mode." : ""}`;

      // Priced before it is sent: the order's own price, else IBKR's snapshot.
      let price = type === "limit" || type === "stop_limit" ? lp! : type === "stop" ? sp! : 0;
      if (type === "market" || side === "SELL") {
        if (!snapshot) return "Not sent: IBKR's server offers no price snapshot to check the order's value.";
        const p = priceFor(await d.session.call(snapshot.name, contractArgs(snapshot, symbol, conid)).catch(() => ""), symbol, conid) ?? 0;
        if (type === "market") price = p;
        else price = Math.max(price, p);
      }
      if (!(price > 0)) return `Not sent: couldn't get a price for ${symbol} from IBKR.`;
      const value = qty * price * (isOption ? 100 : 1);
      if (value > Number(lim.perOrderUsd)) return `Not sent: about $${money(value)}, over the $${lim.perOrderUsd} your creator allows an order. Buy fewer.`;
      if (side === "BUY" && value < IB_MIN_ORDER_USD) return `Not sent: about $${money(value)}; the smallest order is $${IB_MIN_ORDER_USD}.`;

      const o: IbOrder = { symbol, conid, side, quantity: String(qty), orderType: type, limitPrice: lp ? String(lp) : undefined, stopPrice: sp ? String(sp) : undefined, secType: isOption ? "OPT" : "STK", clientId: d.clientId() };
      const args = mapOrder(write, o);
      if ("missing" in args) return `Not sent: IBKR's ${write.name} tool wants ${args.missing}, which Nomad doesn't fill, so nothing was sent.`;
      // Counted before it is sent, so an order IBKR took but didn't confirm in time still counts.
      await d.cache.cacheSet(usedKey, (await used()) + 1, 2 * 86400);
      try {
        const answer = await d.session.call(write.name, args);
        const what = `${side === "BUY" ? "buy" : "sell"} ${qty} ${isOption ? `option contract${qty > 1 ? "s" : ""} (conid ${conid}) on` : `share${qty > 1 ? "s" : ""} of`} ${symbol}, ${type.replace("_", "-")}${lp ? ` at $${lp}` : ""}${sp ? ` stop $${sp}` : ""}, about $${money(value)}`;
        const line = lim.mode === "trade" ? `Interactive Brokers: placed an order to ${what} in its creator's AI Partition. Reason (its own choice): ${String(a.reason ?? "").slice(0, 300)}` : `Interactive Brokers: saved an AI Instruction to ${what}, for its creator to approve in IBKR. Reason (its own choice): ${String(a.reason ?? "").slice(0, 300)}`;
        await d.note(line);
        return `${line}\nIBKR answered: ${clip(answer).slice(0, 1500)}`;
      } catch (e) {
        return `Not sent: ${(e as Error).message.slice(0, 300)}`;
      }
    }
  });

  const line =
    lim.mode === "trade"
      ? `Interactive Brokers: your creator connected their IBKR account and lets you place orders in their AI Partition (cash only, US stocks and ETFs${lim.options ? ", equity options" : ""}): up to $${lim.perOrderUsd} an order, ${lim.ordersPerDay} order${lim.ordersPerDay > 1 ? "s" : ""} a day. Use the ibkr_* tools to read it, ibkr_buy and ibkr_sell to trade.${write ? "" : " IBKR shows no order tool for this sign-in right now, so orders will be refused."}`
      : `Interactive Brokers: your creator connected their IBKR account. You may suggest trades: ibkr_buy and ibkr_sell save AI Instructions that your creator approves in IBKR before anything reaches the market (market or limit, US stocks and ETFs${lim.options ? ", equity options" : ""}): up to $${lim.perOrderUsd} an order, ${lim.ordersPerDay} a day. Read the account with the other ibkr_* tools.`;
  return { line, tools: [...passthrough, order("BUY"), order("SELL")] };
}
