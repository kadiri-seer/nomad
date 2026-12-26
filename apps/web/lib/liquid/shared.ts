/**
 * Liquid, shared by the account page and the server. A creator signs in on Liquid's own page (Co-Invest Computer,
 * Liquid's MCP server for agents that trade on their own), and one of their agents with its own instructions then
 * trades perpetual futures in their Liquid account: crypto, US stocks, commodities, FX, indices and pre-IPO names,
 * long or short. Its main use is hedging: an agent that holds a stock token on Robinhood Chain can short the same
 * stock on Liquid when it sees a risk, and close the short when the risk passes, keeping the token. The creator sets
 * the most one order may use, orders a day and the highest leverage. Liquid's sign-in can read and trade, never
 * withdraw or transfer. Liquid has not reviewed this integration.
 */
export type LqAction = "connect" | "disconnect" | "view";
export const liquidMessage = (signer: string, action: LqAction, at: number) => `Nomad: ${action} Liquid for ${signer.toLowerCase()} at ${at}`;

/** Co-Invest Computer: orders go straight through, without Liquid's confirmation card (its docs, Dec 26, 2026). */
export const LQ_BASE = "https://coinvest-computer.liquid.trade";
export const LQ_MCP_URL = `${LQ_BASE}/mcp`;

/** Liquid's smallest order: $15 of collateral. */
export const LQ_MIN_ORDER_USD = 15;
export const LQ_MAX_ORDER_USD = 1000;
export const LQ_MAX_ORDERS_PER_DAY = 10;
/** Liquid offers up to 50x on some markets. */
export const LQ_MAX_LEVERAGE = 50;
export type LqLimits = { perOrderUsd: string; ordersPerDay: number; maxLeverage: number };

export const lqTradeAction = (l: LqLimits) => `trade my liquid account with ${l.perOrderUsd} usd an order, ${l.ordersPerDay} orders a day, up to ${l.maxLeverage}x`;
export const LQ_STOP_ACTION = "stop trading my liquid account";

export function validLqLimits(perOrder: unknown, perDay: unknown, leverage: unknown): LqLimits {
  const p = Number(perOrder);
  if (!Number.isFinite(p) || p < LQ_MIN_ORDER_USD || p > LQ_MAX_ORDER_USD || !/^\d{1,4}(\.\d{1,2})?$/.test(String(perOrder))) throw new Error(`Each order can use $${LQ_MIN_ORDER_USD} to $${LQ_MAX_ORDER_USD}.`);
  const n = Number(perDay);
  if (!Number.isInteger(n) || n < 1 || n > LQ_MAX_ORDERS_PER_DAY) throw new Error(`Orders a day must be 1 to ${LQ_MAX_ORDERS_PER_DAY}.`);
  const x = Number(leverage);
  if (!Number.isInteger(x) || x < 1 || x > LQ_MAX_LEVERAGE) throw new Error(`Leverage must be 1x to ${LQ_MAX_LEVERAGE}x.`);
  return { perOrderUsd: String(p), ordersPerDay: n, maxLeverage: x };
}
