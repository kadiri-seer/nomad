import { describe, expect, it } from "vitest";
import type { Address } from "viem";
import { ALL_INFOS } from "@nomad/adapters/catalog";
import { KNOWN_SERVER_VENDORS } from "@nomad/adapters";
import { MemoryRedis } from "../../apps/web/lib/redis";
import { agentStore } from "../../apps/web/lib/server/agents-store";
import { REVIEWERS } from "../../apps/web/lib/bounties/list";
import type { AgentRecord, RunRecord } from "../../apps/web/lib/agents/shared";
import { checkAction, parseCheck, STACK, STACK_NAMES, stepKind } from "../../apps/web/lib/live/shared";
import { cloneDraft, liveIndex, liveSnapshot, runTally, runTrades, scoreOf } from "../../apps/web/lib/server/live";

const W = (n: number) => `0x${String(n).padStart(40, "0")}` as Address;
const agent = (over: Partial<AgentRecord> = {}): AgentRecord =>
  ({
    id: "4",
    name: "Scout",
    template: "trader",
    limits: { perTradeUsd: "0.30", tradesPerDay: 3 },
    runEveryHours: 6,
    status: "active",
    owner: W(1),
    signer: W(1),
    account: W(2),
    salt: "1",
    deferredAction: "0xdead",
    packageHash: "0x00",
    mintTx: "0x00",
    createdAt: 0,
    instructions: "Buy only tokens that pass every check.",
    ...over
  }) as AgentRecord;
const run = (id: string, at: number, over: Partial<RunRecord> = {}): RunRecord => ({
  id: `${id}-${at}`,
  agentId: id,
  startedAt: at,
  endedAt: at + 1,
  calls: [
    { service: "Stoa", tool: "safety_check", at, ok: true },
    { service: "Rushr", tool: "safety", at, ok: true },
    { service: "Public", tool: "public_buy", at, ok: true },
    { service: "Public", tool: "public_buy", at, ok: true, blocked: "about $120.00, over the $100 your creator allows an order." },
    { service: "Nomad", tool: "limits", at, ok: true, blocked: "today's trades are used up" }
  ],
  lines: ["Bought AAPL with 0.30 USDG.", "Bought one call of Stoa service Scan.", "Sold all its HUG for 0.41 USDG.", "Public: bought $50.00 of AAPL, market, about $50.00."],
  txs: [`0x${"ab".repeat(32)}`],
  ...over
});

describe("The integrated stack", () => {
  it("groups the stack as the brief asks, with Toll marked as coming", () => {
    expect(STACK.map((g) => g.title)).toEqual(["Safety & Pre-Trade Checks", "Memory, Identity & Agent Rails", "Trading & Market Venues", "Agent Import (Portability)"]);
    expect(STACK[1].items.find((i) => i.name.startsWith("Toll"))?.soon).toBe(true);
    expect(STACK_NAMES).not.toContain("Toll (x402)");
  });

  it("really counts 35+ apps and markets", () => {
    const all = new Set([...STACK_NAMES, ...KNOWN_SERVER_VENDORS, ...ALL_INFOS.map((a) => a.displayName)].map((n) => n.toLowerCase()));
    expect(all.size).toBeGreaterThanOrEqual(35);
  });
});

describe("Attributing steps", () => {
  it("names each step by kind, and venue orders as trades only when they are orders", () => {
    expect(stepKind("Stoa", "safety_check")).toBe("check");
    expect(stepKind("Stoa", "stoa_buy_service")).toBe("payment");
    expect(stepKind("Memoria", "save_memory")).toBe("memory");
    expect(stepKind("Public", "public_buy")).toBe("trade");
    expect(stepKind("Public", "public_get_portfolio")).toBe("research");
    expect(stepKind("Interactive Brokers", "ibkr_sell")).toBe("trade");
    expect(stepKind("Idlex", "job")).toBe("payment");
    expect(stepKind("Public", "public_buy", "over the limit")).toBe("blocked");
  });

  it("counts a run's trades and what it adds to the totals", () => {
    const r = run("4", 1000);
    expect(runTrades(r)).toBe(3);
    expect(runTally(r)).toEqual({ runs: 1, actions: 4, trades: 3, blocked: 2, "svc:Stoa": 1, "svc:Rushr": 1, "svc:Public": 1, "kind:check": 2, "kind:trade": 1 });
  });

  it("scores an agent from its closed trades, and says Not tracked without them", () => {
    const s = scoreOf(agent({ closed: { n: 4, wins: 3, costMicros: "1200000", outMicros: "1500000" } }), [run("4", 2000), run("4", 1000)]);
    expect(s).toMatchObject({ runs: 2, trades: 6, blocked: 4, closedTrades: 4, winRate: 0.75, lastAt: 2000 });
    expect(s.pnlUsd).toBeCloseTo(0.3);
    expect(scoreOf(agent(), [])).toMatchObject({ winRate: null, pnlUsd: null });
  });
});

describe("Nomad Live", () => {
  const setup = async () => {
    const redis = new MemoryRedis();
    const store = agentStore(redis);
    const house = agent({ id: "1", name: "House Trader", owner: REVIEWERS[0], account: W(11) });
    const shown = agent({ id: "2", name: "Shown", owner: W(3), account: W(12), live: true, template: "blank" });
    const hidden = agent({ id: "3", name: "Private", owner: W(4), account: W(13) });
    for (const a of [house, shown, hidden]) {
      await store.create(a);
      await store.addRun(a.id, run(a.id, Number(a.id) * 1000));
    }
    await liveIndex(redis).show("2", true);
    const deps = { store, redis, allAgents: async () => [house, shown, hidden], flows: async () => ({ spentOnAgents: 25, burned: 7 }), nomadAi: async () => ({ moves: ["Checked Stoa."], services: ["Stoa", "Memoria"] }), now: () => 5000 };
    return { redis, store, deps, house, shown, hidden };
  };

  it("shows house agents and opted-in agents, never private ones", async () => {
    const { deps } = await setup();
    const snap = await liveSnapshot(deps);
    expect(snap.agents.map((a) => [a.name, a.house])).toEqual([
      ["House Trader", true],
      ["Shown", false]
    ]);
    expect(snap.runs.map((r) => r.agent)).toEqual(["Shown", "House Trader"]);
    expect(JSON.stringify(snap)).not.toContain("Private");
    expect(snap.runs[0].steps.find((s) => s.blocked)?.kind).toBe("blocked");
    expect(snap.nomadAi?.services).toEqual(["Stoa", "Memoria"]);
  });

  it("fills the totals once from the runs already kept, from every agent", async () => {
    const { deps, store } = await setup();
    const snap = await liveSnapshot(deps);
    // Active agents counts every agent on Nomad, the private one too.
    expect(snap.totals).toMatchObject({ since: 1000, activeAgents: 3, runs: 3, actions: 12, trades: 9, blocked: 6, checks: 6, nomad: { spentOnAgents: 25, burned: 7 } });
    expect(snap.totals.byService[0]).toEqual({ service: "Stoa", kind: "check", count: 3 });
    // A run after that adds to them; the backfill doesn't run again.
    await store.tally(runTally(run("1", 9000)));
    await store.cacheSet("live-snapshot", null, 1);
    const t = (await store.totals()) as Record<string, string>;
    expect(t.runs).toBe("4");
  });

  it("clones a shown agent's kind, instructions and limits, and nothing of its account", () => {
    const d = cloneDraft(agent({ name: "Scout", limits: { perTradeUsd: "0.50", tradesPerDay: 2 }, runEveryHours: 4 }), 10);
    expect(d).toMatchObject({ name: "Scout (clone)", template: "trader", instructions: "Buy only tokens that pass every check.", from: "Nomad Live: Scout", limits: { perTradeUsd: "0.50", tradesPerDay: 2, runEveryHours: 4 } });
    expect(d.stack).toEqual(["Robinhood Chain", "Stoa", "Rushr", "OddsEngine"]);
    expect(JSON.stringify(d)).not.toMatch(/0x0{30}/);
  });
});

describe("The guardrail check", () => {
  const policy = { maxPerActionUsd: 5, actionsPerDay: 3, usedToday: 1, allowedVenues: ["Stoa"], allowedRecipients: ["0xabc"] };
  it("allows an action inside every limit and lists what it checked", () => {
    const r = checkAction(policy, { kind: "trade", usd: 2, venue: "stoa", side: "buy", priceImpactPct: 0.4 });
    expect(r.allowed).toBe(true);
    expect(r.checked).toEqual(["per-action limit", "daily limit", "allowed venues", "price impact", "no shorting", "no leverage"]);
  });
  it("blocks each kind of overreach with its reason", () => {
    expect(checkAction(policy, { kind: "trade", usd: 9, venue: "Stoa" }).reasons[0]).toMatch(/over the \$5\.00/);
    expect(checkAction({ ...policy, usedToday: 3 }, { kind: "trade", usd: 1, venue: "Stoa" }).reasons[0]).toMatch(/used up/);
    expect(checkAction(policy, { kind: "trade", usd: 1, venue: "Binance" }).reasons[0]).toMatch(/allowed venues/);
    expect(checkAction(policy, { kind: "trade", usd: 1, venue: "Stoa", priceImpactPct: 3 }).reasons[0]).toMatch(/more than 2%/);
    expect(checkAction(policy, { kind: "trade", usd: 1, venue: "Stoa", side: "short" }).reasons[0]).toMatch(/doesn't hold/);
    expect(checkAction(policy, { kind: "trade", usd: 1, venue: "Stoa", leverage: 5 }).reasons[0]).toMatch(/Leverage/);
    expect(checkAction(policy, { kind: "transfer", usd: 1, venue: "Stoa", recipient: "0xdef" }).reasons[0]).toMatch(/allowed recipients/);
    expect(checkAction(policy, { kind: "transfer", usd: 1, venue: "Stoa", recipient: "0xABC" }).allowed).toBe(true);
    expect(checkAction(policy, { kind: "approval", usd: 0, venue: "Stoa" }).allowed).toBe(false);
  });
  it("reads untrusted input and says what is wrong", () => {
    expect(parseCheck(null)).toEqual({ error: "Send {policy, action}. See /docs/agents#live-api." });
    expect(parseCheck({ policy: { maxPerActionUsd: 1 }, action: { kind: "steal", usd: 1 } })).toMatchObject({ error: expect.stringMatching(/action.kind/) });
    const p = parseCheck({ policy: { maxPerActionUsd: "5", allowShort: "yes" }, action: { kind: "trade", usd: "2", side: "sideways" } });
    expect(p).toMatchObject({ policy: { maxPerActionUsd: 5, allowShort: false }, action: { kind: "trade", usd: 2, side: undefined } });
    expect(checkAction({ maxPerActionUsd: Number.NaN }, { kind: "trade", usd: 1 }).allowed).toBe(false);
  });
});
