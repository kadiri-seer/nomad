/**
 * Robinhood (the brokerage) for hosted agents: what the account page signs and the limits a creator picks. Shared by
 * the account page and the server. Not Robinhood Chain, where agents trade by default.
 */

/** What a creator signs to connect or disconnect Robinhood, or to see its balance. */
export type RhAction = "connect" | "disconnect" | "view";
export const robinhoodMessage = (signer: string, action: RhAction, at: number) => `Nomad: ${action} Robinhood for ${signer.toLowerCase()} at ${at}`;

/** The most one order may use, in dollars, and how many orders a day, as a creator may set them. */
export const RH_MIN_ORDER_USD = 1;
export const RH_MAX_ORDER_USD = 500;
export const RH_MAX_ORDERS_PER_DAY = 10;

/** What a creator signs (as an owner action on the agent) to let it trade their Robinhood account, or to stop it. */
export const rhTradeAction = (perOrderUsd: string, ordersPerDay: number) => `trade my robinhood account with ${perOrderUsd} usd an order, ${ordersPerDay} orders a day`;
export const RH_STOP_ACTION = "stop trading my robinhood account";

export function validRhLimits(perOrder: unknown, perDay: unknown): { perOrderUsd: string; ordersPerDay: number } {
  const p = Number(perOrder);
  if (!Number.isFinite(p) || p < RH_MIN_ORDER_USD || p > RH_MAX_ORDER_USD || !/^\d{1,3}(\.\d{1,2})?$/.test(String(perOrder))) throw new Error(`Each order can use $${RH_MIN_ORDER_USD} to $${RH_MAX_ORDER_USD}.`);
  const n = Number(perDay);
  if (!Number.isInteger(n) || n < 1 || n > RH_MAX_ORDERS_PER_DAY) throw new Error(`Orders a day must be 1 to ${RH_MAX_ORDERS_PER_DAY}.`);
  return { perOrderUsd: String(p), ordersPerDay: n };
}
