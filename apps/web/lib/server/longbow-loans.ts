/**
 * Borrowing on Longbow: an agent with its own instructions, whose creator allows it, posts a stock token it holds as
 * collateral in that token's Longbow market (on Morpho Blue) and borrows USDG against it.
 *
 * The guardrails, all enforced here rather than left to the agent's AI:
 * - Only Longbow markets that are live, lend USDG and price the collateral with Chainlink, read back from Morpho Blue
 *   on chain (loan token, collateral and oracle must match what Longbow reports).
 * - The oracle's price must be within 3% of what the token sells for on Stoa now.
 * - A loan opens only at a health factor of 2 or more (the collateral could fall by half before liquidation), and
 *   never past what its creator allows it to owe.
 * - One loan at a time, and the agent never buys the token it has posted (no looping).
 * - Every 15 minutes, whether or not the agent runs, the loan's health is checked; below 1.5 it is paid down back to
 *   2 from the agent's USDG, its idle cash in Longbow, then by selling its other tokens. If that is not enough, its
 *   creator is told.
 */
import { encodeFunctionData, erc20Abi, type Address, type Hex } from "viem";
import type { LoanRecord } from "../agents/shared";
import { HEALTH_AT_BORROW, MORPHO, MORPHO_ABI, ORACLE_ABI } from "../longbow/shared";

type Call = { to: Address; data: Hex; value?: bigint };
type Reader = { readContract(args: { address: Address; abi: readonly unknown[]; functionName: string; args?: readonly unknown[] }): Promise<unknown> };
type Params = LoanRecord["params"];

/** What Longbow's server says about one market (get_market). */
export type LongbowMarket = {
  symbol: string;
  status?: string;
  closed?: boolean;
  maxLTV?: number;
  availableToBorrowUSDG?: number;
  oracle?: { type?: string; address?: string; label?: string } | string;
  collateralAddress?: string;
  loanAddress?: string;
  marketId?: string;
};

/** A loan's state now, in plain units: the collateral in tokens, the debt and values in USDG. */
export type LoanState = {
  collateral: bigint;
  debt: bigint;
  borrowShares: bigint;
  /** USDG per token, from the market's oracle. */
  price: number;
  collateralUsd: number;
  debtUsd: number;
  /** How far from liquidation: 1 is liquidation, Infinity with no debt. */
  health: number;
  /** The token price at which it would be liquidated, in USDG. */
  liquidationPrice: number | null;
  lltv: number;
};

const ORACLE_SCALE = 10n ** 36n;
const WAD = 10n ** 18n;

const tuple = (p: Params) => ({ loanToken: p.loanToken, collateralToken: p.collateralToken, oracle: p.oracle, irm: p.irm, lltv: BigInt(p.lltv) });

/** The loan's state from Morpho's position and market, and the oracle's price. */
export function loanState(o: { collateral: bigint; borrowShares: bigint; totalBorrowAssets: bigint; totalBorrowShares: bigint; oraclePrice: bigint; lltv: bigint; collateralDecimals: number }): LoanState {
  const debt = o.borrowShares === 0n || o.totalBorrowShares === 0n ? 0n : (o.borrowShares * o.totalBorrowAssets + o.totalBorrowShares - 1n) / o.totalBorrowShares;
  const valueIn = (o.collateral * o.oraclePrice) / ORACLE_SCALE;
  const maxDebt = (valueIn * o.lltv) / WAD;
  const lltv = Number(o.lltv) / 1e18;
  const tokens = Number(o.collateral) / 10 ** o.collateralDecimals;
  const debtUsd = Number(debt) / 1e6;
  // Morpho's oracle price is loan units per collateral unit, scaled by 1e36: times 10^decimals gives USDG micros
  // per whole token (kept six more decimals here for precision).
  const price = Number((o.oraclePrice * 10n ** BigInt(o.collateralDecimals)) / 10n ** 30n) / 1e12;
  return {
    collateral: o.collateral,
    debt,
    borrowShares: o.borrowShares,
    price,
    collateralUsd: Number(valueIn) / 1e6,
    debtUsd,
    health: debt === 0n ? Infinity : Number(maxDebt) / Number(debt),
    liquidationPrice: debt === 0n || tokens === 0 ? null : debtUsd / (tokens * lltv),
    lltv
  };
}

/** How much more it may borrow on this collateral and keep a health factor of 2 or more. */
export function borrowRoom(s: Pick<LoanState, "collateral" | "debt">, oraclePrice: bigint, lltv: bigint): bigint {
  const maxDebt = (((s.collateral * oraclePrice) / ORACLE_SCALE) * lltv) / WAD;
  const room = maxDebt / BigInt(HEALTH_AT_BORROW) - s.debt;
  return room > 0n ? room : 0n;
}

/** How much to repay to bring the health factor back to 2. */
export function repayToHealthy(s: Pick<LoanState, "collateral" | "debt">, oraclePrice: bigint, lltv: bigint): bigint {
  const maxDebt = (((s.collateral * oraclePrice) / ORACLE_SCALE) * lltv) / WAD;
  const target = maxDebt / BigInt(HEALTH_AT_BORROW);
  return s.debt > target ? s.debt - target : 0n;
}

export function longbowLoans(d: { client: Reader; usdg: Address; market(symbol: string): Promise<LongbowMarket | null> }) {
  const read = <T,>(address: Address, abi: readonly unknown[], functionName: string, args: readonly unknown[] = []) => d.client.readContract({ address, abi, functionName, args }) as Promise<T>;
  const same = (a?: string | null, b?: string | null) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

  async function onChain(rec: Pick<LoanRecord, "marketId" | "params" | "collateralDecimals">, holder: Address) {
    const [pos, mkt, price] = await Promise.all([
      read<readonly [bigint, bigint, bigint]>(MORPHO, MORPHO_ABI, "position", [rec.marketId, holder]),
      read<readonly [bigint, bigint, bigint, bigint, bigint, bigint]>(MORPHO, MORPHO_ABI, "market", [rec.marketId]),
      read<bigint>(rec.params.oracle, ORACLE_ABI, "price")
    ]);
    return { price, state: loanState({ collateral: pos[2], borrowShares: pos[1], totalBorrowAssets: mkt[2], totalBorrowShares: mkt[3], oraclePrice: price, lltv: BigInt(rec.params.lltv), collateralDecimals: rec.collateralDecimals }) };
  }

  return {
    /**
     * The market for this token, if it passes every check: live on Longbow, lending USDG, priced by Chainlink, and the
     * same loan token, collateral and oracle on Morpho Blue itself. Otherwise why not, in plain words.
     */
    async market(symbol: string, token: Address): Promise<{ ok: true; rec: Omit<LoanRecord, "openedAt">; available: bigint } | { ok: false; why: string }> {
      const m = await d.market(symbol).catch(() => null);
      if (!m || !m.marketId) return { ok: false, why: `Longbow has no market for ${symbol}.` };
      if (m.closed || (m.status && m.status !== "live")) return { ok: false, why: `Longbow's ${symbol} market is not open for borrowing.` };
      const oracle = typeof m.oracle === "object" ? m.oracle : null;
      if (!oracle || oracle.type !== "chainlink" || !oracle.address) return { ok: false, why: `Longbow's ${symbol} market is not priced by Chainlink, so Nomad does not borrow there.` };
      if (!same(m.loanAddress, d.usdg)) return { ok: false, why: `Longbow's ${symbol} market does not lend USDG.` };
      if (!same(m.collateralAddress, token)) return { ok: false, why: `Longbow's ${symbol} market takes a different token than the one it holds.` };
      const p = await read<readonly [Address, Address, Address, Address, bigint]>(MORPHO, MORPHO_ABI, "idToMarketParams", [m.marketId]).catch(() => null);
      if (!p || !same(p[0], d.usdg) || !same(p[1], token) || !same(p[2], oracle.address) || p[4] === 0n) return { ok: false, why: `Longbow's ${symbol} market did not match on chain, so Nomad does not borrow there.` };
      const decimals = Number(await read<number>(token, erc20Abi as readonly unknown[], "decimals"));
      const available = BigInt(Math.floor(Math.max(0, Number(m.availableToBorrowUSDG ?? 0)) * 1e6));
      return {
        ok: true,
        available,
        rec: { marketId: m.marketId as Hex, symbol, collateral: token, collateralDecimals: decimals, params: { loanToken: p[0], collateralToken: p[1], oracle: p[2], irm: p[3], lltv: p[4].toString() } }
      };
    },
    /** The open loan's state now, and the oracle's raw price. */
    state: (rec: Pick<LoanRecord, "marketId" | "params" | "collateralDecimals">, holder: Address) => onChain(rec, holder),
    /** The oracle's raw price for a market not yet borrowed on. */
    oraclePrice: (oracle: Address) => read<bigint>(oracle, ORACLE_ABI, "price")
  };
}
export type LongbowLoans = ReturnType<typeof longbowLoans>;

/** Post `amount` of the token and borrow `borrow` USDG, to the agent itself, in one transaction. */
export const openCalls = (rec: Pick<LoanRecord, "params">, amount: bigint, borrow: bigint, account: Address): Call[] => [
  ...(amount > 0n
    ? [
        { to: rec.params.collateralToken, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [MORPHO, amount] }) },
        { to: MORPHO, data: encodeFunctionData({ abi: MORPHO_ABI, functionName: "supplyCollateral", args: [tuple(rec.params), amount, account, "0x"] }) }
      ]
    : []),
  { to: MORPHO, data: encodeFunctionData({ abi: MORPHO_ABI, functionName: "borrow", args: [tuple(rec.params), borrow, 0n, account, account] }) }
];

/**
 * What repaying all of a loan may take: its debt as last recorded, plus 1% and 0.01 USDG for the interest since Morpho
 * last updated the market (the approval is set back to 0 right after, so the margin is never left approved).
 */
export const repayAllCover = (debt: bigint) => debt + debt / 100n + 10_000n;

/**
 * Repay. Part of it: an exact amount of USDG. All of it: every borrow share (approving a little over the debt, for the
 * interest since Morpho last updated), then the collateral back to the agent.
 */
export function repayCalls(rec: Pick<LoanRecord, "params">, account: Address, o: { amount: bigint } | { allShares: bigint; debt: bigint; collateral: bigint }): Call[] {
  if ("amount" in o) {
    return [
      { to: rec.params.loanToken, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [MORPHO, o.amount] }) },
      { to: MORPHO, data: encodeFunctionData({ abi: MORPHO_ABI, functionName: "repay", args: [tuple(rec.params), o.amount, 0n, account, "0x"] }) }
    ];
  }
  const cover = repayAllCover(o.debt);
  return [
    { to: rec.params.loanToken, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [MORPHO, cover] }) },
    ...(o.allShares > 0n ? [{ to: MORPHO, data: encodeFunctionData({ abi: MORPHO_ABI, functionName: "repay", args: [tuple(rec.params), 0n, o.allShares, account, "0x"] }) }] : []),
    { to: rec.params.loanToken, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [MORPHO, 0n] }) },
    ...(o.collateral > 0n ? [{ to: MORPHO, data: encodeFunctionData({ abi: MORPHO_ABI, functionName: "withdrawCollateral", args: [tuple(rec.params), o.collateral, account, account] }) }] : [])
  ];
}
