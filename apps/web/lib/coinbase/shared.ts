/**
 * Coinbase for hosted agents: what the account page signs and the limits a creator picks. Shared by the account page
 * and the server. An agent trades its creator's Coinbase Advanced Trade portfolio through a trade-only API key the
 * creator makes; Coinbase's own spend limits and automatic stop still apply on top of Nomad's.
 */

/** What a creator signs to connect or disconnect Coinbase, or to see their portfolio. */
export type CbAction = "connect" | "disconnect" | "view";
/** Connecting includes a hash of the key, so a signature can't be replayed with another key. */
export const coinbaseMessage = (signer: string, action: CbAction, at: number, keyHash = "") =>
  `Nomad: ${action} Coinbase for ${signer.toLowerCase()} at ${at}${keyHash ? ` key ${keyHash}` : ""}`;

/** The most one order may use, in dollars, and how many orders a day, as a creator may set them. */
export const CB_MIN_ORDER_USD = 1;
export const CB_MAX_ORDER_USD = 500;
export const CB_MAX_ORDERS_PER_DAY = 10;
/** What an agent may trade there. Futures, perpetuals and options are left out: no leverage. */
export const CB_MARKETS = ["crypto", "stocks"] as const;
export type CbMarket = (typeof CB_MARKETS)[number];
export type CbLimits = { perOrderUsd: string; ordersPerDay: number; markets: CbMarket[] };

/** What a creator signs (as an owner action on the agent) to let it trade their Coinbase portfolio, or to stop it. */
export const cbTradeAction = (l: CbLimits) => `trade my coinbase portfolio with ${l.perOrderUsd} usd an order, ${l.ordersPerDay} orders a day, ${[...l.markets].sort().join(" and ")}`;
export const CB_STOP_ACTION = "stop trading my coinbase portfolio";

export function validCbLimits(perOrder: unknown, perDay: unknown, markets: unknown): CbLimits {
  const p = Number(perOrder);
  if (!Number.isFinite(p) || p < CB_MIN_ORDER_USD || p > CB_MAX_ORDER_USD || !/^\d{1,3}(\.\d{1,2})?$/.test(String(perOrder))) throw new Error(`Each order can use $${CB_MIN_ORDER_USD} to $${CB_MAX_ORDER_USD}.`);
  const n = Number(perDay);
  if (!Number.isInteger(n) || n < 1 || n > CB_MAX_ORDERS_PER_DAY) throw new Error(`Orders a day must be 1 to ${CB_MAX_ORDERS_PER_DAY}.`);
  const m = Array.isArray(markets) ? [...new Set(markets.filter((x): x is CbMarket => (CB_MARKETS as readonly string[]).includes(String(x))))].sort() : [];
  if (!m.length) throw new Error("Pick crypto, stocks, or both.");
  return { perOrderUsd: String(p), ordersPerDay: n, markets: m };
}

/**
 * A fingerprint of the key exactly as it is pasted, part of what the creator signs when connecting it (Web Crypto, so
 * the page and the server compute the same thing).
 */
export async function coinbaseKeyHash(k: { file?: unknown; name?: unknown; privateKey?: unknown }): Promise<string> {
  const text = JSON.stringify([typeof k.file === "string" ? k.file : "", typeof k.name === "string" ? k.name : "", typeof k.privateKey === "string" ? k.privateKey : ""]);
  const d = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 16);
}
