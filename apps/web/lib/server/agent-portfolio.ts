/**
 * What an agent is worth, for its creator: its USDG, its tokens at Stoa's price now (against what it paid), and how
 * that compares with what its creator put in (USDG sent to it from their account, minus USDG they took back), read
 * from the chain. A Hyperliquid agent also shows its creator's Hyperliquid account.
 */
import { erc20Abi, parseAbiItem, type Address, type PublicClient } from "viem";
import { USDG } from "../accounts/chain";
import type { AgentRecord, Position } from "../agents/shared";
import type { HlState } from "./hyperliquid";
import { MORPHO, MORPHO_ABI, ORACLE_ABI, VAULT_ABI } from "../longbow/shared";
import { loanState } from "./longbow-loans";

export type Holding = { symbol: string; token: Address; amount: number; valueUsd: number | null; costUsd: number; changePct: number | null; boughtAt: number };
export type Portfolio = {
  id: string;
  usdg: number;
  holdings: Holding[];
  /** USDG plus every holding Stoa could price. */
  valueUsd: number;
  /** Some holding had no price, so valueUsd leaves it out. */
  partial: boolean;
  /** USDG its creator sent it minus USDG they took back; null when the chain could not be read. */
  putInUsd: number | null;
  pnlUsd: number | null;
  pnlPct: number | null;
  hyperliquid?: { accountValueUsd: number; positions: { coin: string; side: "long" | "short"; unrealizedPnlUsd: number }[] } | null;
  /** USDG it keeps in Longbow's USDG vault (idle cash), counted in valueUsd. */
  longbowUsd?: number;
  /** Its open Longbow loan: the collateral posted and what it owes, counted in valueUsd as the difference. */
  loan?: { symbol: string; collateral: number; collateralUsd: number; debtUsd: number; health: number | null; liquidationPrice: number | null } | null;
};

const TRANSFER = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)");
/** Robinhood Chain makes about 9 blocks a second; the RPC answers at most 10M blocks per USDG log query. */
const BLOCKS_PER_SECOND = 10;
const CHUNK = 9_900_000n;

type Cache = { cacheGet<T>(key: string): Promise<T | null>; cacheSet(key: string, value: unknown, seconds: number): Promise<void> };
type Funding = { block: string; inMicros: string; outMicros: string };

/** USDG its creator sent the agent and took back, scanned once from its creation and then only the new blocks. */
export async function putIn(client: Pick<PublicClient, "getBlockNumber" | "getLogs">, cache: Cache, a: AgentRecord, now: number) {
  const key = `fund:${a.id}`;
  const head = await client.getBlockNumber();
  const saved = await cache.cacheGet<Funding>(key);
  const ageBlocks = BigInt(Math.ceil(((now - a.createdAt) / 1000) * BLOCKS_PER_SECOND)) + 100_000n;
  let from = saved ? BigInt(saved.block) + 1n : head > ageBlocks ? head - ageBlocks : 0n;
  let inMicros = BigInt(saved?.inMicros ?? "0");
  let outMicros = BigInt(saved?.outMicros ?? "0");
  const yours = [...new Set([a.owner, a.signer].map((x) => x.toLowerCase()))] as Address[];
  while (from <= head) {
    const to = from + CHUNK - 1n < head ? from + CHUNK - 1n : head;
    const [ins, outs] = await Promise.all([
      client.getLogs({ address: USDG, event: TRANSFER, args: { from: yours, to: a.account }, fromBlock: from, toBlock: to }),
      client.getLogs({ address: USDG, event: TRANSFER, args: { from: a.account, to: yours }, fromBlock: from, toBlock: to })
    ]);
    for (const l of ins) inMicros += l.args.value ?? 0n;
    for (const l of outs) outMicros += l.args.value ?? 0n;
    from = to + 1n;
  }
  await cache.cacheSet(key, { block: head.toString(), inMicros: inMicros.toString(), outMicros: outMicros.toString() } satisfies Funding, 90 * 86_400);
  return Number(inMicros - outMicros) / 1e6;
}

export type PortfolioDeps = {
  client: Pick<PublicClient, "getBlockNumber" | "getLogs" | "readContract">;
  cache: Cache;
  positions(id: string): Promise<Position[]>;
  /** Stoa's price now for each token (lowercase address), null when it has none. */
  prices(tokens: Address[]): Promise<Map<string, number | null>>;
  hl?: ((user: Address) => Promise<HlState>) | null;
  now: number;
};

const round = (n: number, d = 4) => Number(n.toFixed(d));

export async function portfolio(d: PortfolioDeps, a: AgentRecord): Promise<Portfolio> {
  const cached = await d.cache.cacheGet<Portfolio>(`pf:${a.id}`);
  if (cached) return cached;
  const balance = (token: Address) => d.client.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [a.account] });
  const held = await d.positions(a.id);
  const [usdgRaw, amounts, prices, put, hl] = await Promise.all([
    balance(USDG),
    Promise.all(held.map((p) => balance(p.token).catch(() => BigInt(p.amount)))),
    held.length ? d.prices(held.map((p) => p.token)).catch(() => new Map<string, number | null>()) : Promise.resolve(new Map<string, number | null>()),
    putIn(d.client, d.cache, a, d.now).catch(() => null),
    a.venue === "hyperliquid" && d.hl ? d.hl(a.signer).catch(() => null) : Promise.resolve(undefined)
  ]);
  // Idle cash in Longbow's USDG vault, in USDG (its shares at the vault's rate).
  let partial = false;
  const inVault = a.longbowVault
    ? await (async () => {
        const shares = (await d.client.readContract({ address: a.longbowVault!, abi: VAULT_ABI, functionName: "balanceOf", args: [a.account] })) as bigint;
        return shares > 0n ? Number((await d.client.readContract({ address: a.longbowVault!, abi: VAULT_ABI, functionName: "convertToAssets", args: [shares] })) as bigint) / 1e6 : 0;
      })().catch(() => null)
    : 0;
  if (inVault === null) partial = true;
  // An open Longbow loan, read from Morpho Blue and the market's oracle.
  const loan = a.loan
    ? await (async () => {
        const l = a.loan!;
        const [pos, mkt, price] = await Promise.all([
          d.client.readContract({ address: MORPHO, abi: MORPHO_ABI, functionName: "position", args: [l.marketId, a.account] }) as Promise<readonly [bigint, bigint, bigint]>,
          d.client.readContract({ address: MORPHO, abi: MORPHO_ABI, functionName: "market", args: [l.marketId] }) as Promise<readonly [bigint, bigint, bigint, bigint, bigint, bigint]>,
          d.client.readContract({ address: l.params.oracle, abi: ORACLE_ABI, functionName: "price" }) as Promise<bigint>
        ]);
        const st = loanState({ collateral: pos[2], borrowShares: pos[1], totalBorrowAssets: mkt[2], totalBorrowShares: mkt[3], oraclePrice: price, lltv: BigInt(l.params.lltv), collateralDecimals: l.collateralDecimals });
        return { symbol: l.symbol, collateral: round(Number(st.collateral) / 10 ** l.collateralDecimals, 6), collateralUsd: round(st.collateralUsd), debtUsd: round(st.debtUsd), health: Number.isFinite(st.health) ? round(st.health, 2) : null, liquidationPrice: st.liquidationPrice === null ? null : round(st.liquidationPrice, 2) };
      })().catch(() => null)
    : undefined;
  if (loan === null) partial = true;
  const usdg = Number(usdgRaw) / 1e6;
  const holdings: Holding[] = held
    .map((p, i) => {
      const amount = Number(amounts[i]) / 10 ** p.decimals;
      const price = prices.get(p.token.toLowerCase()) ?? null;
      const valueUsd = price === null ? null : amount * price;
      if (valueUsd === null && amount > 0) partial = true;
      const costUsd = Number(p.costMicros) / 1e6;
      return { symbol: p.symbol, token: p.token, amount: round(amount, 6), valueUsd: valueUsd === null ? null : round(valueUsd), costUsd: round(costUsd), changePct: valueUsd === null || costUsd <= 0 ? null : round(((valueUsd - costUsd) / costUsd) * 100, 1), boughtAt: p.boughtAt };
    })
    .filter((h) => h.amount > 0);
  const valueUsd = round(usdg + (inVault ?? 0) + (loan ? loan.collateralUsd - loan.debtUsd : 0) + holdings.reduce((s, h) => s + (h.valueUsd ?? 0), 0));
  const pnlUsd = put !== null && put > 0 && !partial ? round(valueUsd - put) : null;
  const out: Portfolio = {
    id: a.id,
    usdg: round(usdg),
    holdings,
    valueUsd,
    partial,
    putInUsd: put === null ? null : round(put),
    pnlUsd,
    pnlPct: pnlUsd !== null && put ? round((pnlUsd / put) * 100, 1) : null,
    ...(inVault ? { longbowUsd: round(inVault) } : {}),
    ...(loan !== undefined ? { loan } : {}),
    ...(hl !== undefined
      ? { hyperliquid: hl ? { accountValueUsd: round(hl.accountValue), positions: hl.positions.filter((p) => p.size !== 0).map((p) => ({ coin: p.coin, side: p.size > 0 ? ("long" as const) : ("short" as const), unrealizedPnlUsd: round(p.unrealizedPnl) })) } : null }
      : {})
  };
  await d.cache.cacheSet(`pf:${a.id}`, out, 60);
  return out;
}
