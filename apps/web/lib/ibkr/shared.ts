/**
 * Interactive Brokers, shared by the account page and the server. A creator connects their IBKR account with IBKR's
 * own sign-in, and one of their agents with its own instructions then works in it, in one of two modes:
 *
 * - "suggest": the agent saves AI Instructions in IBKR (Review & Approve). Nothing reaches the market until the
 *   creator converts an instruction into an order on an IBKR platform. Any IBKR account with AI Integration can use it.
 * - "trade": the agent places orders itself inside the creator's AI Partition (IBKR Autonomous Trading), which the
 *   creator funds and IBKR walls off from the rest of the account. Only accounts IBKR has approved for it.
 *
 * Either way the creator sets the most one order may use and how many a day, and whether equity options are allowed.
 */
export type IbAction = "connect" | "disconnect" | "view";
export const ibkrMessage = (signer: string, action: IbAction, at: number) => `Nomad: ${action} Interactive Brokers for ${signer.toLowerCase()} at ${at}`;

export const IB_MCP_URL = "https://api.ibkr.com/v1/api/mcp-public";

export const IB_MIN_ORDER_USD = 5;
export const IB_MAX_ORDER_USD = 1000;
export const IB_MAX_ORDERS_PER_DAY = 10;
export type IbMode = "suggest" | "trade";
export type IbLimits = { mode: IbMode; perOrderUsd: string; ordersPerDay: number; options: boolean };

export const ibTradeAction = (l: IbLimits) =>
  `${l.mode === "trade" ? "trade my ibkr ai partition" : "suggest trades in my ibkr account"} with ${l.perOrderUsd} usd an order, ${l.ordersPerDay} orders a day, ${l.options ? "options allowed" : "no options"}`;
export const IB_STOP_ACTION = "stop working in my ibkr account";

export function validIbLimits(mode: unknown, perOrder: unknown, perDay: unknown, options: unknown): IbLimits {
  if (mode !== "suggest" && mode !== "trade") throw new Error("Pick suggest (you approve each order) or trade (it places orders in your AI Partition).");
  const p = Number(perOrder);
  if (!Number.isFinite(p) || p < IB_MIN_ORDER_USD || p > IB_MAX_ORDER_USD || !/^\d{1,4}(\.\d{1,2})?$/.test(String(perOrder))) throw new Error(`Each order can use $${IB_MIN_ORDER_USD} to $${IB_MAX_ORDER_USD}.`);
  const n = Number(perDay);
  if (!Number.isInteger(n) || n < 1 || n > IB_MAX_ORDERS_PER_DAY) throw new Error(`Orders a day must be 1 to ${IB_MAX_ORDERS_PER_DAY}.`);
  return { mode, perOrderUsd: String(p), ordersPerDay: n, options: options === true };
}
