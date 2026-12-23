/**
 * The tools an agent with its own instructions gets for its creator's Robinhood brokerage account (their Agentic
 * account, through Robinhood's Trading MCP; see robinhood-account.ts).
 *
 * Research tools are Robinhood's own read-only tools, as Robinhood describes them (looked up live and kept for a few
 * hours), with the account filled in. Orders go through Nomad's tools only: robinhood_buy and robinhood_sell place
 * market orders in dollars or shares, within the limits the creator set (the most one order may use, orders a day), in
 * US regular hours, after Robinhood's own review of the order. Every order is written to the agent's moves.
 */
import { randomUUID } from "node:crypto";
import type { AgentRecord } from "../agents/shared";
import { geminiSchema, type ExtraTool } from "./agent-tools";
import type { McpTool } from "./mcp";
import type { RhSession } from "./robinhood-account";

/** Robinhood's read-only tools an agent may use for research, when Robinhood lists them. */
export const RH_READ_TOOLS = [
  "get_portfolio",
  "get_equity_positions",
  "get_equity_orders",
  "get_equity_quotes",
  "get_equity_tradability",
  "search",
  "get_equity_fundamentals",
  "get_equity_analyst_ratings",
  "get_equity_historicals",
  "get_equity_technical_indicators",
  "get_earnings_calendar",
  "get_index_quotes"
];
const SERVICE = "Robinhood";
const TOOLS_KEY = "rh-tools";

type Cache = { cacheGet<T>(key: string): Promise<T | null>; cacheSet(key: string, value: unknown, ttlSeconds: number): Promise<void> };

/** New York time now, and whether US regular hours are on (Monday to Friday, 9:30 to 16:00; holidays aside). */
export function usMarket(now: number) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false }).formatToParts(new Date(now)).map((p) => [p.type, p.value])
  ) as Record<string, string>;
  const h = Number(parts.hour) % 24;
  const m = Number(parts.minute);
  const minutes = h * 60 + m;
  const weekday = !["Sat", "Sun"].includes(parts.weekday);
  return { open: weekday && minutes >= 570 && minutes < 960, clock: `${parts.weekday} ${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")} New York time` };
}

/** Positions from get_equity_positions, wherever Robinhood puts them in its answer. */
export function positionsIn(text: string): { symbol: string; quantity: number }[] {
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    return [];
  }
  const out: { symbol: string; quantity: number }[] = [];
  const walk = (v: unknown, depth: number) => {
    if (depth > 5 || !v || typeof v !== "object") return;
    if (Array.isArray(v)) return v.forEach((x) => walk(x, depth + 1));
    const o = v as Record<string, unknown>;
    const q = Number(o.quantity ?? o.shares);
    if (typeof o.symbol === "string" && Number.isFinite(q) && q > 0) out.push({ symbol: o.symbol.toUpperCase(), quantity: q });
    else for (const x of Object.values(o)) walk(x, depth + 1);
  };
  walk(j, 0);
  return out;
}

/** The order's id and state from Robinhood's answer, when it says. */
export function orderIn(text: string): { id: string | null; state: string | null } {
  try {
    const j = JSON.parse(text) as Record<string, unknown>;
    const o = ((j.order as Record<string, unknown>) ?? j) as Record<string, unknown>;
    return { id: typeof o.id === "string" ? o.id : typeof o.order_id === "string" ? o.order_id : null, state: typeof o.state === "string" ? o.state : typeof o.status === "string" ? o.status : null };
  } catch {
    return { id: null, state: null };
  }
}

const cleanSymbol = (s: unknown) => String(s ?? "").trim().toUpperCase().replace(/^\$/, "");
const SYMBOL = /^[A-Z][A-Z0-9.]{0,9}$/;
const money = (n: number) => n.toFixed(2);

/** Drops account_number from a Robinhood tool's schema (Nomad fills it in), and the rest goes to Gemini's form. */
function withoutAccount(schema: unknown): Record<string, unknown> {
  const s = (schema && typeof schema === "object" ? { ...(schema as Record<string, unknown>) } : { type: "object", properties: {} }) as Record<string, unknown>;
  const props = { ...((s.properties as Record<string, unknown>) ?? {}) };
  delete props.account_number;
  delete props.cursor;
  s.properties = props;
  if (Array.isArray(s.required)) s.required = (s.required as string[]).filter((r) => r !== "account_number" && r !== "cursor");
  return geminiSchema(s);
}

export type RhToolDeps = {
  session: RhSession;
  agent: AgentRecord;
  cache: Cache;
  now: number;
  day: string;
  /** Writes a line to the agent's moves. */
  note(text: string): Promise<void>;
  /** The time now, for market hours when an order is placed (Date.now by default). */
  clock?: () => number;
};

/** The prompt line describing the account and limits, and the tools. */
export async function robinhoodTools(d: RhToolDeps): Promise<{ line: string; tools: ExtraTool[] }> {
  const lim = d.agent.rhAccount!;
  const acct = d.session.accountNumber;
  const usedKey = `rh-orders:${d.agent.id}:${d.day}`;
  const used = async () => (await d.cache.cacheGet<number>(usedKey)) ?? 0;
  const market = usMarket(d.now);
  if (!acct) {
    return { line: "Robinhood: your creator connected Robinhood, but has no Agentic account there yet, so you cannot trade it. Tell them in a report if it matters to your plan.", tools: [] };
  }

  let listed = await d.cache.cacheGet<McpTool[]>(TOOLS_KEY).catch(() => null);
  if (!listed) {
    listed = (await d.session.listTools().catch(() => [] as McpTool[])).filter((t) => RH_READ_TOOLS.includes(t.name));
    if (listed.length) await d.cache.cacheSet(TOOLS_KEY, listed, 6 * 3600).catch(() => undefined);
  }
  const read: ExtraTool[] = listed.map((t) => {
    const needsAccount = JSON.stringify(t.inputSchema ?? {}).includes('"account_number"');
    const params = withoutAccount(t.inputSchema);
    const hasParams = Object.keys((params.properties as object) ?? {}).length > 0;
    return {
      service: SERVICE,
      declaration: { name: `robinhood_${t.name}`.slice(0, 64), description: `Robinhood (your creator's brokerage account): ${(t.description ?? t.name).replace(/\s+/g, " ").slice(0, 600)}`, ...(hasParams ? { parameters: params } : {}) },
      run: (args) => d.session.call(t.name, needsAccount ? { ...args, account_number: acct } : args)
    };
  });

  /** Robinhood's own review of the order, then the order itself (a fresh id, so a retry can't place it twice). */
  const order = async (args: Record<string, string>) => {
    await d.session.call("review_equity_order", { account_number: acct, type: "market", time_in_force: "gfd", market_hours: "regular_hours", ...args }).catch((e) => {
      throw new Error(`Robinhood's review refused it: ${(e as Error).message}`);
    });
    // Counted before it is sent, so an order Robinhood took but didn't confirm in time still counts.
    await d.cache.cacheSet(usedKey, (await used()) + 1, 2 * 86400);
    const placed = await d.session.call("place_equity_order", { account_number: acct, type: "market", time_in_force: "gfd", market_hours: "regular_hours", ...args, ref_id: randomUUID() });
    return orderIn(placed);
  };
  const gate = async (): Promise<string | null> => {
    const m = usMarket((d.clock ?? Date.now)());
    if (!m.open) return `The US stock market is closed now (${m.clock}). Orders go through Monday to Friday, 9:30 to 16:00 New York time; try in a later run.`;
    if ((await used()) >= lim.ordersPerDay) return `Today's ${lim.ordersPerDay} Robinhood orders are used up.`;
    return null;
  };
  const stateText = (o: { id: string | null; state: string | null }) => `${o.state ? ` Robinhood says it is ${o.state}.` : ""}${o.id ? ` Order ${o.id}.` : ""}`;

  const trade: ExtraTool[] = [
    {
      service: SERVICE,
      declaration: {
        name: "robinhood_buy",
        description: `Buys a US stock or ETF in your creator's Robinhood Agentic account with dollars (a market order, fractional shares), at most $${lim.perOrderUsd}. Only in US regular hours. Robinhood reviews it first. If your creator turned on trade approvals in Robinhood, it waits for their approval there.`,
        parameters: { type: "object", properties: { symbol: { type: "string", description: "Ticker, like AAPL" }, dollars: { type: "number", description: `1 to ${lim.perOrderUsd}` }, reason: { type: "string" } }, required: ["symbol", "dollars", "reason"] }
      },
      run: async (a) => {
        const symbol = cleanSymbol(a.symbol);
        if (!SYMBOL.test(symbol)) return "Give a ticker, like AAPL (robinhood_search finds one from a name).";
        const dollars = Math.floor(Number(a.dollars) * 100) / 100;
        if (!(dollars >= 1)) return "An order needs at least $1.";
        if (dollars > Number(lim.perOrderUsd)) return `Your creator allows at most $${lim.perOrderUsd} an order.`;
        const no = await gate();
        if (no) return no;
        try {
          const o = await order({ symbol, side: "buy", dollar_amount: money(dollars) });
          const line = `Robinhood: placed an order to buy $${money(dollars)} of ${symbol} in its creator's Agentic account.${stateText(o)} Reason (its own choice): ${String(a.reason ?? "").slice(0, 300)}`;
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
        name: "robinhood_sell",
        description: "Sells a stock or ETF you hold in your creator's Robinhood Agentic account (a market order): all of it, or part. Only in US regular hours.",
        parameters: { type: "object", properties: { symbol: { type: "string" }, portion: { type: "number", description: "Share of the position to sell, from 0.01 to 1 (1 sells all of it)" }, reason: { type: "string" } }, required: ["symbol", "reason"] }
      },
      run: async (a) => {
        const symbol = cleanSymbol(a.symbol);
        const portion = a.portion === undefined ? 1 : Number(a.portion);
        if (!(portion > 0 && portion <= 1)) return "portion must be between 0.01 and 1.";
        const no = await gate();
        if (no) return no;
        try {
          const held = positionsIn(await d.session.call("get_equity_positions", { account_number: acct })).find((p) => p.symbol === symbol);
          if (!held) return `The Agentic account holds no ${symbol}.`;
          const qty = Math.floor(held.quantity * portion * 1e6) / 1e6;
          if (!(qty > 0)) return "That is less than the smallest amount Robinhood sells.";
          const o = await order({ symbol, side: "sell", quantity: String(qty) });
          const line = `Robinhood: placed an order to sell ${qty} ${symbol} (${portion === 1 ? "all of it" : `${Math.round(portion * 100)}%`}) in its creator's Agentic account.${stateText(o)} Reason (its own choice): ${String(a.reason ?? "").slice(0, 300)}`;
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
        name: "robinhood_cancel_order",
        description: "Cancels an open order in your creator's Robinhood Agentic account (find its id with robinhood_get_equity_orders).",
        parameters: { type: "object", properties: { order_id: { type: "string" }, reason: { type: "string" } }, required: ["order_id", "reason"] }
      },
      run: async (a) => {
        const id = String(a.order_id ?? "").trim();
        if (!/^[0-9a-f-]{8,64}$/i.test(id)) return "Give the order's id from robinhood_get_equity_orders.";
        try {
          await d.session.call("cancel_equity_order", { account_number: acct, order_id: id });
          const line = `Robinhood: asked to cancel order ${id}. Reason (its own choice): ${String(a.reason ?? "").slice(0, 200)}`;
          await d.note(line);
          return line;
        } catch (e) {
          return `Not cancelled: ${(e as Error).message.slice(0, 200)}`;
        }
      }
    }
  ];

  const left = Math.max(0, lim.ordersPerDay - (await used()));
  const line = [
    `Robinhood: your creator connected their Robinhood brokerage account (Agentic account ending ${acct.slice(-4)}). You may trade US stocks and ETFs there with robinhood_buy and robinhood_sell: at most $${lim.perOrderUsd} an order, ${lim.ordersPerDay} orders a day (${left} left today), market orders in US regular hours only (Monday to Friday, 9:30 to 16:00 New York time; it is ${market.clock}, so the market is ${market.open ? "open" : "closed"}).`,
    `Research it with the robinhood_* tools (quotes, fundamentals, ratings, price history, your positions and orders). This is real money in a real brokerage account: buy only what your strategy and research support, and say why.`
  ].join(" ");
  return { line, tools: [...read, ...trade] };
}
