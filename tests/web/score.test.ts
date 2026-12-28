import { describe, expect, it } from "vitest";
import type { Address, Hex } from "viem";
import { MemoryRedis } from "../../apps/web/lib/redis";
import { agentStore } from "../../apps/web/lib/server/agents-store";
import { REVIEWERS } from "../../apps/web/lib/bounties/list";
import type { AgentRecord, RunRecord } from "../../apps/web/lib/agents/shared";
import { scoreOf, SELF_REPORTED_CAP, type AgentStats } from "../../apps/web/lib/score/shared";
import { agentRunTally, guardCard, hostedCard, hostedStats, lookupScore, writeScores } from "../../apps/web/lib/server/score";

const DAY = 86_400_000;
const W = (n: number) => `0x${String(n).padStart(40, "0")}` as Address;
const agent = (over: Partial<AgentRecord> = {}): AgentRecord =>
  ({
    id: "7",
    name: "Steady",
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
    createdAt: 1,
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
    { service: "Rushr", tool: "buy", at, ok: true },
    { service: "Rushr", tool: "buy", at, ok: true, blocked: "over the per-trade limit" }
  ],
  lines: ["Bought HUG with 0.30 USDG."],
  txs: [],
  ...over
});
const stats = (over: Partial<AgentStats> = {}): AgentStats => ({ runs: 200, acted: 200, actions: 400, trades: 100, blocked: 0, callsOk: 1000, callsFailed: 0, payments: 10, paymentsFailed: 0, ...over });

describe("The Nomad Score formula", () => {
  it("gives a perfect record 1000, and its five parts add up to it", () => {
    const s = scoreOf({ stats: stats(), ageDays: 120, closed: { n: 20, wins: 14, costUsd: 10, outUsd: 12 }, identity: true, selfReported: false });
    expect(s.value).toBe(1000);
    expect(s.band).toBe("Strong");
    expect(s.parts.map((p) => p.max).reduce((a, b) => a + b, 0)).toBe(1000);
  });

  it("gives no number before 10 runs and 3 days", () => {
    expect(scoreOf({ stats: stats({ runs: 9 }), ageDays: 30, closed: null, identity: true, selfReported: false }).value).toBeNull();
    const young = scoreOf({ stats: stats(), ageDays: 2, closed: null, identity: true, selfReported: false });
    expect(young.value).toBeNull();
    expect(young.reason).toContain("10 runs and 3 days");
  });

  it("takes discipline away as limits hold it back, to none at one hold in four", () => {
    const at = (blocked: number) => scoreOf({ stats: stats({ actions: 300, blocked }), ageDays: 120, closed: null, identity: true, selfReported: false }).parts.find((p) => p.key === "discipline")!.points;
    expect(at(0)).toBe(300);
    expect(at(100)).toBe(0);
    expect(at(25)).toBeLessThan(300);
  });

  it("scores results at the middle until there are 5 closed trades", () => {
    const r = scoreOf({ stats: stats(), ageDays: 120, closed: { n: 4, wins: 0, costUsd: 10, outUsd: 1 }, identity: true, selfReported: false }).parts.find((p) => p.key === "results")!;
    expect(r.points).toBe(125);
    expect(r.note).toContain("only 4 closed trades");
    const bad = scoreOf({ stats: stats(), ageDays: 120, closed: { n: 10, wins: 1, costUsd: 10, outUsd: 5 }, identity: true, selfReported: false }).parts.find((p) => p.key === "results")!;
    expect(bad.points).toBe(0);
  });

  it("caps self-reported agents at 700 and gives them no identity points", () => {
    const s = scoreOf({ stats: stats(), ageDays: 120, closed: null, identity: true, selfReported: true });
    expect(s.value).toBe(SELF_REPORTED_CAP);
    expect(s.parts.find((p) => p.key === "identity")!.points).toBe(0);
  });
});

describe("Counting a hosted agent's runs", () => {
  it("counts actions, holds, calls and whether the run acted, leaving Nomad's own checks out", () => {
    const t = agentRunTally(run("7", 1, { calls: [...run("7", 1).calls, { service: "Nomad", tool: "limits", at: 1, ok: true, blocked: "today's trades are used up" }] }));
    expect(t).toMatchObject({ runs: 1, acted: 1, actions: 1, trades: 1, blocked: 1, callsOk: 2, callsFailed: 0 });
    const readOnly = agentRunTally(run("7", 2, { calls: [{ service: "Stoa", tool: "safety_check", at: 2, ok: true }], lines: ["Checked HUG with Stoa."] }));
    expect(readOnly.acted).toBe(0);
  });

  it("fills its counts once from the kept runs, without counting a run twice", async () => {
    const store = agentStore(new MemoryRedis());
    const a = agent();
    await store.create(a);
    for (let i = 1; i <= 3; i++) await store.addRun(a.id, run(a.id, i));
    // The runner already counted the newest run before anyone looked at the score.
    await store.agentTally(a.id, agentRunTally(run(a.id, 3)));
    expect((await hostedStats(store, a)).runs).toBe(3);
    await store.agentTally(a.id, agentRunTally(run(a.id, 4)));
    expect((await hostedStats(store, a)).runs).toBe(4);
  });
});

describe("Who can see a score", () => {
  const setup = async () => {
    const redis = new MemoryRedis();
    const store = agentStore(redis);
    const house = agent({ id: "1", name: "House", owner: REVIEWERS[0], account: W(11), passport: { id: "42" } as AgentRecord["passport"] });
    const shown = agent({ id: "2", name: "Shown", owner: W(3), account: W(12), live: true });
    const hidden = agent({ id: "3", name: "Hidden", owner: W(4), account: W(13) });
    for (const a of [house, shown, hidden]) {
      await store.create(a);
      for (let i = 1; i <= 12; i++) await store.addRun(a.id, run(a.id, i));
    }
    return { redis, store, house, shown, hidden };
  };

  it("shows house and shown agents by id or wallet, and keeps others private", async () => {
    const { redis, store } = await setup();
    const now = 40 * DAY;
    const byId = await lookupScore(store, redis, "1", now);
    expect(byId && "card" in byId && byId.card.name).toBe("House");
    const byWallet = await lookupScore(store, redis, W(12).toLowerCase(), now);
    expect(byWallet && "card" in byWallet && byWallet.card.value).toBeGreaterThan(0);
    const hidden = await lookupScore(store, redis, W(13), now);
    expect(hidden).toEqual({ private: true, name: "Hidden" });
    expect(JSON.stringify(hidden)).not.toContain("stats");
    expect(await lookupScore(store, redis, W(99), now)).toBeNull();
  });

  it("scores an agent behind Nomad Guard from its reports, marked self-reported", async () => {
    const redis = new MemoryRedis();
    const id = "g_0123456789abcdef";
    await redis.cmd(["HSET", `nomad:guard:${id}`, "name", "Elsewhere", "at", "1"]);
    await redis.cmd(["HSET", `nomad:guard:life:${id}`, "allowed", "300", "refused", "2", "firstAt", "1"]);
    const card = await guardCard(redis, id, 100 * DAY);
    expect(card?.selfReported).toBe(true);
    expect(card?.value).toBeLessThanOrEqual(SELF_REPORTED_CAP);
    expect(await guardCard(redis, "g_nothere", DAY)).toBeNull();
  });
});

describe("Writing scores on chain", () => {
  const fakeChain = (over: Partial<{ code: boolean; gas: bigint }> = {}) => {
    const given: { agentId: bigint; value: number; endpoint: string }[] = [];
    return {
      given,
      chain: {
        hasCode: async () => over.code ?? true,
        gas: async () => over.gas ?? 10n ** 17n,
        give: async (agentId: bigint, value: number, endpoint: string) => {
          given.push({ agentId, value, endpoint });
          return `0x${"cd".repeat(32)}` as Hex;
        }
      }
    };
  };
  const setup = async () => {
    const store = agentStore(new MemoryRedis());
    const withId = agent({ id: "1", owner: REVIEWERS[0], account: W(11), passport: { id: "42" } as AgentRecord["passport"] });
    const noId = agent({ id: "2", owner: REVIEWERS[0], account: W(12) });
    for (const a of [withId, noId]) {
      await store.create(a);
      for (let i = 1; i <= 12; i++) await store.addRun(a.id, run(a.id, i));
    }
    return { store, agents: async () => [withId, noId] };
  };

  it("gives feedback for public agents with an identity, then waits a week unless the score moves", async () => {
    const { store, agents } = await setup();
    const f = fakeChain();
    expect(await writeScores({ store, agents, chain: f.chain, now: () => 40 * DAY })).toBe(1);
    expect(f.given[0]).toMatchObject({ agentId: 42n, endpoint: "https://www.thenomad.website/score/1" });
    const card = await hostedCard(store, (await agents())[0], 40 * DAY);
    expect(card.onchain?.value).toBe(f.given[0].value);
    await store.unlock("score-onchain");
    expect(await writeScores({ store, agents, chain: f.chain, now: () => 41 * DAY })).toBe(0);
    await store.unlock("score-onchain");
    expect(await writeScores({ store, agents, chain: f.chain, now: () => 48 * DAY })).toBe(1);
  });

  it("writes nothing without the registry or gas", async () => {
    const { store, agents } = await setup();
    expect(await writeScores({ store, agents, chain: fakeChain({ code: false }).chain, now: () => 40 * DAY })).toBe(0);
    await store.unlock("score-onchain");
    expect(await writeScores({ store, agents, chain: fakeChain({ gas: 1n }).chain, now: () => 40 * DAY })).toBe(0);
  });
});
