import { describe, expect, it } from "vitest";
import type { Address } from "viem";
import { MemoryRedis } from "../../apps/web/lib/redis";
import { agentStore } from "../../apps/web/lib/server/agents-store";
import { LONGBOW_USDG_VAULT, MORPHO } from "../../apps/web/lib/longbow/shared";
import { portfolio, putIn } from "../../apps/web/lib/server/agent-portfolio";
import { USDG } from "../../apps/web/lib/accounts/chain";
import type { AgentRecord, Position } from "../../apps/web/lib/agents/shared";

const OWNER = "0x1111111111111111111111111111111111111111" as Address;
const SIGNER = "0x2222222222222222222222222222222222222222" as Address;
const WALLET = "0x3333333333333333333333333333333333333333" as Address;
const TOKEN = "0x4444444444444444444444444444444444444444" as Address;
const NOW = 1_800_000_000_000;

const agent = (over: Partial<AgentRecord> = {}) =>
  ({ id: "7", name: "Scout", template: "trader", limits: { perTradeUsd: "1.00", tradesPerDay: 3 }, runEveryHours: 6, status: "active", owner: OWNER, signer: SIGNER, account: WALLET, salt: "1", deferredAction: "0x", sessionAddress: OWNER, sessionEntityId: 1, sessionDeadline: 0, packageHash: "0x", mintTx: "0x", createdAt: NOW - 86_400_000, ...over }) as AgentRecord;

/** A chain with USDG transfers: you sent 10, then 5; took back 3; a swap sent it 2 (not yours, so not counted). */
function chain(head = 1_000_000_000n) {
  const transfers = [
    { from: OWNER, to: WALLET, value: 10_000_000n, block: head - 500_000n },
    { from: SIGNER, to: WALLET, value: 5_000_000n, block: head - 400_000n },
    { from: WALLET, to: OWNER, value: 3_000_000n, block: head - 300_000n },
    { from: "0x9999999999999999999999999999999999999999", to: WALLET, value: 2_000_000n, block: head - 200_000n }
  ];
  const queries: [bigint, bigint][] = [];
  const balances: Record<string, bigint> = { [USDG.toLowerCase()]: 9_000_000n, [TOKEN.toLowerCase()]: 2n * 10n ** 18n };
  return {
    queries,
    head: () => head,
    setHead: (h: bigint) => void (head = h),
    client: {
      getBlockNumber: async () => head,
      getLogs: (async (q: { args: { from: Address | Address[]; to: Address | Address[] }; fromBlock: bigint; toBlock: bigint }) => {
        expect(q.toBlock - q.fromBlock).toBeLessThan(10_000_000n);
        queries.push([q.fromBlock, q.toBlock]);
        const has = (want: Address | Address[], x: string) => [want].flat().some((w) => w.toLowerCase() === x.toLowerCase());
        return transfers.filter((t) => t.block >= q.fromBlock && t.block <= q.toBlock && has(q.args.from, t.from) && has(q.args.to, t.to)).map((t) => ({ args: { value: t.value } }));
      }) as never,
      readContract: (async ({ address }: { address: Address }) => balances[address.toLowerCase()] ?? 0n) as never
    }
  };
}

describe("an agent's portfolio", () => {
  it("counts only USDG you sent and took back, scanning in chunks and then only new blocks", async () => {
    const c = chain();
    const cache = agentStore(new MemoryRedis());
    expect(await putIn(c.client, cache, agent(), NOW)).toBe(12);
    expect(c.queries.length).toBeGreaterThan(0);
    const before = c.queries.length;
    c.setHead(c.head() + 50n);
    expect(await putIn(c.client, cache, agent(), NOW)).toBe(12);
    expect(c.queries.slice(before).every(([f]) => f > c.head() - 100n)).toBe(true);
  });
  it("reads an old agent across several 10M-block chunks", async () => {
    const c = chain();
    const cache = agentStore(new MemoryRedis());
    expect(await putIn(c.client, cache, agent({ createdAt: NOW - 30 * 86_400_000 }), NOW)).toBe(12);
    expect(c.queries.length).toBeGreaterThanOrEqual(6);
  });
  it("values USDG and tokens at Stoa's price, against what you put in and what each cost", async () => {
    const c = chain();
    const cache = agentStore(new MemoryRedis());
    const pos: Position = { token: TOKEN, symbol: "HOOKR", decimals: 18, amount: (2n * 10n ** 18n).toString(), costMicros: "2000000", boughtAt: NOW - 3_600_000 };
    const p = await portfolio({ client: c.client, cache, positions: async () => [pos], prices: async () => new Map([[TOKEN.toLowerCase(), 1.5]]), now: NOW }, agent());
    expect(p).toMatchObject({ usdg: 9, valueUsd: 12, partial: false, putInUsd: 12, pnlUsd: 0, pnlPct: 0 });
    expect(p.holdings).toEqual([{ symbol: "HOOKR", token: TOKEN, amount: 2, valueUsd: 3, costUsd: 2, changePct: 50, boughtAt: NOW - 3_600_000 }]);
  });
  it("says when a token has no price, and then gives no up-or-down figure", async () => {
    const c = chain();
    const pos: Position = { token: TOKEN, symbol: "HOOKR", decimals: 18, amount: "1", costMicros: "2000000", boughtAt: 1 };
    const p = await portfolio({ client: c.client, cache: agentStore(new MemoryRedis()), positions: async () => [pos], prices: async () => new Map(), now: NOW }, agent());
    expect(p).toMatchObject({ partial: true, valueUsd: 9, pnlUsd: null, pnlPct: null });
    expect(p.holdings[0].valueUsd).toBeNull();
  });
  it("counts idle cash in Longbow's vault in the agent's value", async () => {
    const c = chain();
    const read = c.client.readContract as unknown as (a: { address: Address; functionName?: string }) => Promise<bigint>;
    c.client.readContract = (async (a: { address: Address; functionName: string }) =>
      a.address === LONGBOW_USDG_VAULT ? (a.functionName === "balanceOf" ? 7_900_000n : 8_000_000n) : read(a)) as never;
    const p = await portfolio({ client: c.client, cache: agentStore(new MemoryRedis()), positions: async () => [], prices: async () => new Map(), now: NOW }, agent({ longbowVault: LONGBOW_USDG_VAULT }));
    expect(p).toMatchObject({ usdg: 9, longbowUsd: 8, valueUsd: 17, putInUsd: 12, pnlUsd: 5, partial: false });
  });

  it("counts an open Longbow loan as its collateral less what it owes, with its health", async () => {
    const c = chain();
    const ORACLE = "0x5555555555555555555555555555555555555555" as Address;
    const read = c.client.readContract as unknown as (a: { address: Address; functionName?: string }) => Promise<unknown>;
    c.client.readContract = (async (a: { address: Address; functionName: string }) => {
      if (a.address === MORPHO && a.functionName === "position") return [0n, 3_000_000n, 10n ** 19n];
      if (a.address === MORPHO && a.functionName === "market") return [0n, 0n, 6_000_000n, 6_000_000n, 0n, 0n];
      if (a.address === ORACLE) return 10n ** 24n;
      return read(a);
    }) as never;
    const loan = { marketId: `0x${"66".repeat(32)}`, symbol: "NVDA", collateral: TOKEN, collateralDecimals: 18, params: { loanToken: USDG, collateralToken: TOKEN, oracle: ORACLE, irm: ORACLE, lltv: "625000000000000000" }, openedAt: 1 } as AgentRecord["loan"];
    const p = await portfolio({ client: c.client, cache: agentStore(new MemoryRedis()), positions: async () => [], prices: async () => new Map(), now: NOW }, agent({ loan }));
    // 9 USDG in its wallet, 10 NVDA at 1 posted, 3 owed: worth 16.
    expect(p).toMatchObject({ usdg: 9, valueUsd: 16, partial: false, loan: { symbol: "NVDA", collateral: 10, collateralUsd: 10, debtUsd: 3, health: 2.08, liquidationPrice: 0.48 } });
  });

  it("adds the Hyperliquid account for an agent that trades there", async () => {
    const c = chain();
    const p = await portfolio(
      { client: c.client, cache: agentStore(new MemoryRedis()), positions: async () => [], prices: async () => new Map(), hl: async () => ({ accountValue: 21.5, withdrawable: 9, positions: [{ coin: "ETH", size: -0.003, entryPx: 4000, unrealizedPnl: 0.42, marginUsed: 4, leverage: 3 }] }), now: NOW },
      agent({ venue: "hyperliquid" })
    );
    expect(p.hyperliquid).toEqual({ accountValueUsd: 21.5, positions: [{ coin: "ETH", side: "short", unrealizedPnlUsd: 0.42 }] });
  });
});
