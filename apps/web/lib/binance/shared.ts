/**
 * Binance for hosted agents: what the account page signs and the limits a creator picks (shared by page and server).
 * An agent trades spot inside its creator's Binance Agentic sub-account, through Binance's agent server
 * (Binance Agent OS), which the creator signs in to. The sub-account starts empty, the creator funds it, and Binance
 * gives agents no way to withdraw from it.
 */

export type BnAction = "connect" | "disconnect" | "view";
export const binanceMessage = (signer: string, action: BnAction, at: number) => `Nomad: ${action} Binance for ${signer.toLowerCase()} at ${at}`;

export const BN_MCP_URL = "https://agent.binance.com/mcp/agentic";
/** Stablecoins agents price their orders in. */
export const BN_QUOTES = ["USDT", "USDC", "FDUSD"] as const;
export const BN_MIN_ORDER_USD = 5;
export const BN_MAX_ORDER_USD = 500;
export const BN_MAX_ORDERS_PER_DAY = 10;
export type BnLimits = { perOrderUsd: string; ordersPerDay: number };

export const bnTradeAction = (l: BnLimits) => `trade my binance agentic account with ${l.perOrderUsd} usd an order, ${l.ordersPerDay} orders a day`;
export const BN_STOP_ACTION = "stop trading my binance agentic account";

export function validBnLimits(perOrder: unknown, perDay: unknown): BnLimits {
  const p = Number(perOrder);
  if (!Number.isFinite(p) || p < BN_MIN_ORDER_USD || p > BN_MAX_ORDER_USD || !/^\d{1,3}(\.\d{1,2})?$/.test(String(perOrder))) throw new Error(`Each order can use $${BN_MIN_ORDER_USD} to $${BN_MAX_ORDER_USD}.`);
  const n = Number(perDay);
  if (!Number.isInteger(n) || n < 1 || n > BN_MAX_ORDERS_PER_DAY) throw new Error(`Orders a day must be 1 to ${BN_MAX_ORDERS_PER_DAY}.`);
  return { perOrderUsd: String(p), ordersPerDay: n };
}
