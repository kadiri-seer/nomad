/**
 * Public.com, shared by the account page and the server. A creator signs in with Public, and one of their agents with
 * its own instructions then trades in their Public brokerage account through Public's hosted MCP server, in the
 * markets they allow (stocks and ETFs, crypto, options, prediction markets), within the most one order may use and
 * orders a day. Nomad asks Public only to read and trade: never for deposits, withdrawals, transfers or payment methods.
 */
export type PbAction = "connect" | "disconnect" | "view";
export const publicMessage = (signer: string, action: PbAction, at: number) => `Nomad: ${action} Public for ${signer.toLowerCase()} at ${at}`;

export const PB_MCP_URL = "https://mcp.public.com/mcp";
export const PB_RESOURCE = "https://mcp.public.com";

export const PB_MARKETS = ["stocks", "crypto", "options", "events"] as const;
export type PbMarket = (typeof PB_MARKETS)[number];
export const PB_MARKET_NAMES: Record<PbMarket, string> = { stocks: "stocks and ETFs", crypto: "crypto", options: "options", events: "prediction markets" };

export const PB_MIN_ORDER_USD = 1;
export const PB_MAX_ORDER_USD = 1000;
export const PB_MAX_ORDERS_PER_DAY = 10;
export type PbLimits = { perOrderUsd: string; ordersPerDay: number; markets: PbMarket[] };

export const pbTradeAction = (l: PbLimits) => `trade my public account with ${l.perOrderUsd} usd an order, ${l.ordersPerDay} orders a day, in ${l.markets.join(", ")}`;
export const PB_STOP_ACTION = "stop trading my public account";

export function validPbLimits(perOrder: unknown, perDay: unknown, markets: unknown): PbLimits {
  const p = Number(perOrder);
  if (!Number.isFinite(p) || p < PB_MIN_ORDER_USD || p > PB_MAX_ORDER_USD || !/^\d{1,4}(\.\d{1,2})?$/.test(String(perOrder))) throw new Error(`Each order can use $${PB_MIN_ORDER_USD} to $${PB_MAX_ORDER_USD}.`);
  const n = Number(perDay);
  if (!Number.isInteger(n) || n < 1 || n > PB_MAX_ORDERS_PER_DAY) throw new Error(`Orders a day must be 1 to ${PB_MAX_ORDERS_PER_DAY}.`);
  const m = Array.isArray(markets) ? PB_MARKETS.filter((x) => markets.includes(x)) : [];
  if (!m.length || (Array.isArray(markets) && markets.some((x) => !(PB_MARKETS as readonly unknown[]).includes(x)))) throw new Error("Pick at least one market: stocks, crypto, options or prediction markets.");
  return { perOrderUsd: String(p), ordersPerDay: n, markets: m };
}
