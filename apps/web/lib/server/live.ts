/**
 * Nomad Live, on the server: which agents it shows (Nomad's house agents, run by the team, and agents whose creators
 * opted in), their recent runs with each step attributed to the service that did it, a scoreboard, Nomad's running
 * totals, and cloning a shown agent's setup into a deploy draft. Everything here is read-only except the totals,
 * which runs add to, and the drafts, which expire on their own.
 */
import type { Address } from "viem";
import { REVIEWERS } from "../bounties/list";
import type { AgentRecord, RunRecord } from "../agents/shared";
import { BURN_ADDRESS } from "../agents/shared";
import { balanceOf, readAgents } from "../economy";
import { parseMoves, MOVES_URL } from "../agent";
import { stepKind, type LiveAgent, type LiveRun, type LiveSnapshot, type LiveStep, type LiveTotals, type StepKind } from "../live/shared";
import { TOKEN_CA } from "../token";
import type { RedisLike } from "../redis";
import type { AgentStore } from "./agents-store";
import type { AgentDraft } from "./agent-drafts";
import { hostedCard } from "./score";

const LIVE_SET = "nomad:live:agents";
const RUNS_READ = 12;
const FEED_RUNS = 40;
const CACHE_S = 60;

/** A run's trades: on-chain buys and sells from its lines, and orders a venue took from its tool calls. */
const TRADE_LINE = /^(Bought (?!one call|\$ZENI)|Sold all its|Sold "|Closed its|Opened a|Bet \$)/;
export function runTrades(r: Pick<RunRecord, "lines" | "calls">): number {
  const onChain = r.lines.filter((l) => TRADE_LINE.test(l)).length;
  const venue = r.calls.filter((c) => c.ok && !c.blocked && stepKind(c.service, c.tool) === "trade").length;
  return onChain + venue;
}

/** What one run adds to Nomad's running totals. */
export function runTally(r: RunRecord): Record<string, number> {
  const out: Record<string, number> = { runs: 1, actions: r.lines.length, trades: runTrades(r), blocked: r.calls.filter((c) => c.blocked).length };
  for (const c of r.calls) {
    if (!c.ok || c.blocked || c.service === "Nomad") continue;
    out[`svc:${c.service}`] = (out[`svc:${c.service}`] ?? 0) + 1;
    out[`kind:${stepKind(c.service, c.tool)}`] = (out[`kind:${stepKind(c.service, c.tool)}`] ?? 0) + 1;
  }
  return out;
}

const steps = (r: RunRecord): LiveStep[] =>
  r.calls.slice(0, 40).map((c) => ({ service: c.service, tool: c.tool, ok: c.ok, kind: stepKind(c.service, c.tool, c.blocked), ...(c.blocked ? { blocked: c.blocked } : {}) }));

/** Whether an agent is one of Nomad's house agents: run by the team's accounts. */
const houseOwners = new Set(REVIEWERS.map((a) => a.toLowerCase()));
export const isHouse = (a: Pick<AgentRecord, "owner">) => houseOwners.has(a.owner.toLowerCase());

export function liveIndex(redis: RedisLike) {
  return {
    async show(id: string, on: boolean) {
      await redis.cmd([on ? "SADD" : "SREM", LIVE_SET, id]);
    },
    async ids(): Promise<string[]> {
      return ((await redis.cmd(["SMEMBERS", LIVE_SET])) as string[] | null) ?? [];
    }
  };
}

/** The agents Nomad Live shows: house agents and opted-in agents, active or paused, never deleted ones. */
export async function liveAgents(store: AgentStore, redis: RedisLike): Promise<AgentRecord[]> {
  const house = (await Promise.all(REVIEWERS.map((r) => store.ofOwner(r as Address).catch(() => [])))).flat();
  const opted = (await Promise.all((await liveIndex(redis).ids()).map((id) => store.get(id).catch(() => null)))).filter((a): a is AgentRecord => !!a && !!a.live);
  const byId = new Map<string, AgentRecord>();
  for (const a of [...house, ...opted]) byId.set(a.id, a);
  return [...byId.values()];
}

const usd = (micros: string | number | bigint) => Number(micros) / 1e6;

/** One agent's line on the scoreboard, from its recent runs and its closed trades. */
export function scoreOf(a: AgentRecord, runs: RunRecord[]): LiveAgent {
  const c = a.closed;
  return {
    id: a.id,
    name: a.name,
    kind: a.venue ?? a.template,
    house: isHouse(a),
    account: a.account,
    runs: runs.length,
    actions: runs.reduce((n, r) => n + r.lines.length, 0),
    trades: runs.reduce((n, r) => n + runTrades(r), 0),
    blocked: runs.reduce((n, r) => n + r.calls.filter((x) => x.blocked).length, 0),
    closedTrades: c?.n ?? 0,
    winRate: c && c.n > 0 ? c.wins / c.n : null,
    pnlUsd: c && c.n > 0 ? usd(BigInt(c.outMicros) - BigInt(c.costMicros)) : null,
    services: [...new Set(runs.flatMap((r) => r.calls.filter((x) => x.ok && x.service !== "Nomad").map((x) => x.service)))].slice(0, 16),
    lastAt: runs[0]?.startedAt ?? a.lastRunAt ?? null,
    cloneable: !isHouse(a) || a.template !== "blank" || !!a.instructions
  };
}

/** Nomad's running totals, filled in once from the runs already kept when there are none yet. */
export async function proofTotals(store: AgentStore, all: () => Promise<AgentRecord[]>): Promise<Omit<LiveTotals, "nomad">> {
  let t = await store.totals();
  if (!t.since && (await store.lock("proof-backfill", 600))) {
    // First read: count the runs every agent still keeps, then carry on from there.
    const list = await all();
    let since = Date.now();
    for (const a of list) {
      for (const r of await store.runs(a.id, 50).catch(() => [])) {
        await store.tally(runTally(r));
        since = Math.min(since, r.startedAt);
      }
    }
    await store.setSince(since);
    t = await store.totals();
  }
  const byService: LiveTotals["byService"] = [];
  let checks = 0;
  let memories = 0;
  let payments = 0;
  for (const [k, v] of Object.entries(t)) {
    if (!k.startsWith("svc:")) continue;
    const service = k.slice(4);
    const count = Number(v) || 0;
    const kind = stepKind(service, "");
    byService.push({ service, kind, count });
  }
  for (const [k, v] of Object.entries(t)) {
    if (k === "kind:check") checks = Number(v) || 0;
    if (k === "kind:memory") memories = Number(v) || 0;
    if (k === "kind:payment") payments = Number(v) || 0;
  }
  byService.sort((a, b) => b.count - a.count);
  return {
    since: Number(t.since) || null,
    // Every agent on Nomad that is running, not only those on Live.
    activeAgents: (await all().catch(() => [] as AgentRecord[])).filter((a) => a.status === "active").length,
    runs: Number(t.runs) || 0,
    actions: Number(t.actions) || 0,
    trades: Number(t.trades) || 0,
    blocked: Number(t.blocked) || 0,
    byService,
    checks,
    memories,
    payments,
    ponsLaunches: Number(t["pons:launches"]) || 0,
    ponsFeesUsd: (Number(t["pons:feesMicros"]) || 0) / 1e6
  };
}

/** $NOMAD paid to create agents (burned, to the treasury and to creators) and every $NOMAD burned, from the chain. */
export async function nomadFlows(): Promise<LiveTotals["nomad"]> {
  const [agents, burned] = await Promise.all([readAgents(AbortSignal.timeout(45_000)).catch(() => null), balanceOf(TOKEN_CA, BURN_ADDRESS, AbortSignal.timeout(20_000)).catch(() => null)]);
  return {
    spentOnAgents: agents ? agents.burned + agents.toTreasury + agents.toCreators : null,
    burned: burned === null ? null : Number(burned / 10n ** 12n) / 1e6
  };
}

/** Nomad AI's latest moves and the services its last run used, from its public feed. */
export async function nomadAiFeed(): Promise<LiveSnapshot["nomadAi"]> {
  const r = await fetch(MOVES_URL, { cache: "no-store", signal: AbortSignal.timeout(10_000) }).catch(() => null);
  if (!r?.ok) return null;
  const j = (await r.json().catch(() => null)) as { services?: unknown } | null;
  const services = Array.isArray(j?.services) ? j!.services.filter((s): s is string => typeof s === "string" && /^[A-Za-z0-9 ()-]{2,40}$/.test(s)).slice(0, 16) : [];
  return { moves: parseMoves(j), services };
}

/**
 * $NOMAD flows, read from the chain at most every ten minutes. A figure that doesn't answer keeps its last reading
 * (for up to a week), so the page doesn't flicker to nothing when the explorer is slow.
 */
async function cachedFlows(store: AgentStore, read: () => Promise<LiveTotals["nomad"]>): Promise<LiveTotals["nomad"]> {
  const hit = await store.cacheGet<LiveTotals["nomad"]>("live-nomad-flows");
  if (hit) return hit;
  const last = (await store.cacheGet<LiveTotals["nomad"]>("live-nomad-flows-last")) ?? { spentOnAgents: null, burned: null };
  const now = await read().catch(() => ({ spentOnAgents: null, burned: null }));
  const out = { spentOnAgents: now.spentOnAgents ?? last.spentOnAgents, burned: now.burned ?? last.burned };
  await store.cacheSet("live-nomad-flows", out, 600).catch(() => undefined);
  if (now.spentOnAgents !== null || now.burned !== null) await store.cacheSet("live-nomad-flows-last", out, 7 * 86400).catch(() => undefined);
  return out;
}

export type LiveDeps = { store: AgentStore; redis: RedisLike; allAgents: () => Promise<AgentRecord[]>; flows?: () => Promise<LiveTotals["nomad"]>; nomadAi?: () => Promise<LiveSnapshot["nomadAi"]>; now?: () => number };

/** Everything Nomad Live shows, cached for a minute. */
export async function liveSnapshot(d: LiveDeps): Promise<LiveSnapshot> {
  const hit = await d.store.cacheGet<LiveSnapshot>("live-snapshot");
  if (hit) return hit;
  const agents = await liveAgents(d.store, d.redis);
  const withRuns = await Promise.all(agents.map(async (a) => ({ a, runs: await d.store.runs(a.id, RUNS_READ).catch(() => [] as RunRecord[]) })));
  const now = (d.now ?? Date.now)();
  const cards = await Promise.all(withRuns.map(({ a }) => hostedCard(d.store, a, now).catch(() => null)));
  // Ranked by Nomad Score; agents without enough history yet come after, newest activity first.
  const board = withRuns
    .map(({ a, runs }, i) => ({ ...scoreOf(a, runs), score: cards[i]?.value ?? null, band: cards[i]?.band }))
    .sort((x, y) => (y.score ?? -1) - (x.score ?? -1) || Number(y.house) - Number(x.house) || (y.lastAt ?? 0) - (x.lastAt ?? 0));
  const runs: LiveRun[] = withRuns
    .flatMap(({ a, runs }) =>
      runs.map((r) => ({ id: r.id, agentId: a.id, agent: a.name, house: isHouse(a), at: r.startedAt, steps: steps(r), lines: r.lines.slice(0, 8).map((l) => l.slice(0, 400)), txs: r.txs.slice(0, 6), trades: runTrades(r) }))
    )
    .filter((r) => r.lines.length || r.steps.length)
    .sort((x, y) => y.at - x.at)
    .slice(0, FEED_RUNS);
  const [totals, nomad, nomadAi] = await Promise.all([
    proofTotals(d.store, d.allAgents),
    cachedFlows(d.store, d.flows ?? nomadFlows),
    (d.nomadAi ?? nomadAiFeed)().catch(() => null)
  ]);
  const snap: LiveSnapshot = { agents: board, runs, totals: { ...totals, nomad }, nomadAi, at: (d.now ?? Date.now)() };
  await d.store.cacheSet("live-snapshot", snap, CACHE_S).catch(() => undefined);
  return snap;
}

/** A deploy draft from a shown agent: its kind, instructions and limits, for the person cloning it to check and pay. */
export function cloneDraft(a: AgentRecord, now = Date.now()): AgentDraft {
  const name = `${a.name} (clone)`.slice(0, 64);
  return {
    v: 1,
    name,
    template: a.template,
    instructions: (a.instructions ?? "").slice(0, 4000),
    trimmed: (a.instructions ?? "").length > 4000,
    from: `Nomad Live: ${a.name}`.slice(0, 40),
    cloud: [],
    local: [],
    at: now,
    limits: { perTradeUsd: a.limits.perTradeUsd, tradesPerDay: a.limits.tradesPerDay, runEveryHours: a.runEveryHours },
    stack: [...new Set([...(a.venue ? [a.venue === "hyperliquid" ? "Hyperliquid" : "Polymarket"] : ["Robinhood Chain"]), "Stoa", ...(a.template === "trader" || a.template === "stocks" ? ["Rushr", "OddsEngine"] : [])])]
  };
}

export type { StepKind };
