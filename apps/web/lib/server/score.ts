/**
 * Nomad Score on the server: an agent's lifetime counts, its score card, who may see it, and its summary on chain.
 *
 * Hosted agents are counted from their runs (each run adds to `nomad:agent:stats:<id>`; the runs Nomad still keeps
 * fill the counts in once, the first time). Agents behind Nomad Guard elsewhere are counted from their guard's signed
 * reports. A score is public for Nomad's house agents and for agents their creators show on Nomad Live; others say
 * their creator keeps the record private.
 *
 * On chain: once a week, for public agents with an ERC-8004 identity, Nomad's payment wallet gives feedback in the
 * ERC-8004 Reputation Registry on Robinhood Chain: the score as the value, tag1 "nomadScore", tag2 the formula's
 * version, the score page as the endpoint, and the hash of the card. Anyone can read it with getSummary, filtering by
 * Nomad's address. The agent's own wallet owns its identity, so this is feedback from Nomad, as the standard asks.
 */
import { createWalletClient, getAddress, http, isAddress, keccak256, parseAbi, toHex, type Address, type Hex } from "viem";
import type { AgentRecord, RunRecord } from "../agents/shared";
import type { RedisLike } from "../redis";
import { PUBLIC_RPC } from "../accounts/chain";
import { robinhood } from "../accounts/client";
import { AGENT_REGISTRY } from "../erc8004/shared";
import { stepKind } from "../live/shared";
import { scoreOf, scorePage, SCORE_VERSION, type AgentStats, type ScoreCard } from "../score/shared";
import type { AgentStore } from "./agents-store";
import { isHouse, runTrades } from "./live";
import { idlexPayer } from "./runner-keys";
import { serverClient } from "./agent-exec";

/** The ERC-8004 Reputation Registry, at the same address on every mainnet that has it, Robinhood Chain included. */
export const REPUTATION_REGISTRY: Address = "0x8004BAa17C55a88189AE136b182e5fdA19dE9b63";
export const REPUTATION_ABI = parseAbi([
  "function giveFeedback(uint256 agentId, int128 value, uint8 valueDecimals, string tag1, string tag2, string endpoint, string feedbackURI, bytes32 feedbackHash)",
  "function getSummary(uint256 agentId, address[] clientAddresses, string tag1, string tag2) view returns (uint64 count, int128 summaryValue, uint8 summaryValueDecimals)"
]);
export const SCORE_TAG = "nomadScore";
const WEEK = 7 * 86400_000;
const DAY = 86400_000;

const ZERO: AgentStats = { runs: 0, acted: 0, actions: 0, trades: 0, blocked: 0, callsOk: 0, callsFailed: 0, payments: 0, paymentsFailed: 0 };
const READS = new Set(["check", "research", "memory"]);

/** What one run adds to its agent's lifetime counts. */
export function agentRunTally(r: RunRecord): Record<keyof AgentStats, number> {
  const t = { ...ZERO, runs: 1, actions: r.lines.length, trades: runTrades(r) };
  let acted = false;
  for (const c of r.calls) {
    if (c.service === "Nomad") continue;
    if (c.blocked) {
      t.blocked++;
      continue;
    }
    const kind = stepKind(c.service, c.tool);
    if (c.ok) t.callsOk++;
    else t.callsFailed++;
    if (kind === "payment") c.ok ? t.payments++ : t.paymentsFailed++;
    if (c.ok && !READS.has(kind)) acted = true;
  }
  if (acted || t.trades) t.acted = 1;
  return t;
}

const statsFrom = (h: Record<string, string>): AgentStats => Object.fromEntries(Object.keys(ZERO).map((k) => [k, Math.max(0, Number(h[k]) || 0)])) as AgentStats;

/** An agent's lifetime counts, filled in once from the runs Nomad still keeps. */
export async function hostedStats(store: AgentStore, a: AgentRecord): Promise<AgentStats> {
  let h = await store.agentStats(a.id);
  if (!h.since && (await store.lock(`score-backfill:${a.id}`, 120))) {
    // Runs counted since the counts began may also be among the kept runs, so each count takes the larger of the two.
    const sum = { ...ZERO };
    for (const r of await store.runs(a.id, 50).catch(() => [] as RunRecord[])) for (const [k, v] of Object.entries(agentRunTally(r))) sum[k as keyof AgentStats] += v;
    for (const k of Object.keys(ZERO) as (keyof AgentStats)[]) if (sum[k] > (Number(h[k]) || 0)) await store.setAgentStat(a.id, k, String(sum[k]));
    await store.setAgentStat(a.id, "since", String(Date.now()));
    h = await store.agentStats(a.id);
  }
  return statsFrom(h);
}

/** Who may see an agent's score: Nomad's house agents, and agents their creators show on Nomad Live. */
export const scorePublic = (a: AgentRecord) => isHouse(a) || !!a.live;

export async function hostedCard(store: AgentStore, a: AgentRecord, now = Date.now()): Promise<ScoreCard> {
  const stats = await hostedStats(store, a);
  const c = a.closed;
  const closed = c && c.n > 0 ? { n: c.n, wins: c.wins, costUsd: Number(c.costMicros) / 1e6, outUsd: Number(c.outMicros) / 1e6 } : null;
  const ageDays = Math.max(0, (now - (a.createdAt || now)) / DAY);
  const score = scoreOf({ stats, ageDays, closed, identity: !!a.passport, selfReported: false });
  const h = await store.agentStats(a.id);
  const onchain = h.chainTx ? { tx: h.chainTx, at: Number(h.chainAt) || 0, value: Number(h.chainValue) || 0 } : null;
  return {
    ...score,
    id: a.id,
    name: a.name,
    wallet: a.account,
    kind: a.venue ?? a.template,
    house: isHouse(a),
    selfReported: false,
    identity: a.passport ? { id: a.passport.id, registry: AGENT_REGISTRY } : null,
    stats,
    closed,
    ageDays: Math.floor(ageDays),
    page: scorePage(a.id),
    onchain,
    at: now
  };
}

/** An agent behind Nomad Guard outside Nomad, from its guard's reports. */
export async function guardCard(redis: RedisLike, id: string, now = Date.now()): Promise<ScoreCard | null> {
  if (!/^g_[a-f0-9]{16}$/.test(id)) return null;
  const name = (await redis.cmd(["HGET", `nomad:guard:${id}`, "name"])) as string | null;
  if (!name) return null;
  const raw = (await redis.cmd(["HGETALL", `nomad:guard:life:${id}`])) as string[] | Record<string, string> | null;
  const h: Record<string, string> = Array.isArray(raw) ? Object.fromEntries(raw.flatMap((v, i, a) => (i % 2 ? [] : [[v, a[i + 1]]]))) : (raw ?? {});
  const allowed = Number(h.allowed) || 0;
  const refused = Number(h.refused) || 0;
  const firstAt = Number(h.firstAt) || Number(await redis.cmd(["HGET", `nomad:guard:${id}`, "at"])) || now;
  const stats: AgentStats = { ...ZERO, runs: allowed + refused, acted: allowed, actions: allowed, blocked: refused, callsOk: allowed };
  const ageDays = Math.max(0, (now - firstAt) / DAY);
  const score = scoreOf({ stats, ageDays, closed: null, identity: false, selfReported: true });
  return { ...score, id, name, wallet: null, kind: "guarded", house: false, selfReported: true, identity: null, stats, closed: null, ageDays: Math.floor(ageDays), page: scorePage(id), onchain: null, at: now };
}

export type ScoreLookup = { card: ScoreCard } | { private: true; name: string } | null;

/** One agent by its Nomad id, its wallet, or its guard's id. */
export async function lookupScore(store: AgentStore, redis: RedisLike, who: string, now = Date.now()): Promise<ScoreLookup> {
  const q = who.trim();
  if (q.startsWith("g_")) {
    const card = await guardCard(redis, q, now);
    return card ? { card } : null;
  }
  const a = isAddress(q, { strict: false }) ? await store.byAccount(getAddress(q)).catch(() => null) : /^[\w-]{1,64}$/.test(q) ? await store.get(q).catch(() => null) : null;
  if (!a) return null;
  if (!scorePublic(a)) return { private: true, name: a.name };
  const hit = await store.cacheGet<ScoreCard>(`score:${a.id}`);
  if (hit) return { card: hit };
  const card = await hostedCard(store, a, now);
  await store.cacheSet(`score:${a.id}`, card, 300).catch(() => undefined);
  return { card };
}

/** The bytes the on-chain feedback's hash is taken over: the score and what it was made from, in a fixed order. */
export const cardHash = (c: ScoreCard): Hex => keccak256(toHex(JSON.stringify({ id: c.id, value: c.value, version: c.version, parts: c.parts.map((p) => [p.key, p.points]), stats: c.stats, at: c.at })));

type Chain = {
  hasCode(): Promise<boolean>;
  gas(): Promise<bigint>;
  give(agentId: bigint, value: number, endpoint: string, uri: string, hash: Hex): Promise<Hex>;
};
export function reputationChain(secret: Hex): Chain {
  const payer = idlexPayer(secret);
  const client = serverClient();
  const wallet = createWalletClient({ account: payer, chain: robinhood, transport: http(PUBLIC_RPC) });
  return {
    hasCode: async () => ((await client.getCode({ address: REPUTATION_REGISTRY }).catch(() => undefined)) ?? "0x").length > 2,
    gas: () => client.getBalance({ address: payer.address }),
    give: async (agentId, value, endpoint, uri, hash) => {
      const args = [agentId, BigInt(value), 0, SCORE_TAG, SCORE_VERSION, endpoint, uri, hash] as const;
      await client.simulateContract({ account: payer.address, address: REPUTATION_REGISTRY, abi: REPUTATION_ABI, functionName: "giveFeedback", args });
      const tx = await wallet.writeContract({ address: REPUTATION_REGISTRY, abi: REPUTATION_ABI, functionName: "giveFeedback", args });
      const r = await client.waitForTransactionReceipt({ hash: tx, timeout: 60_000 });
      if (r.status !== "success") throw new Error("the feedback transaction reverted");
      return tx;
    }
  };
}
export const scoreWriter = (secret: Hex) => idlexPayer(secret).address;

/**
 * Writes public agents' scores on chain, at most `limit` a call: an agent with an identity and a number, whose last
 * written score is a week old or 25 points away. Never fails the schedule.
 */
export async function writeScores(d: { store: AgentStore; agents: () => Promise<AgentRecord[]>; chain: Chain; now?: () => number }, limit = 3): Promise<number> {
  const now = (d.now ?? Date.now)();
  if (!(await d.store.lock("score-onchain", 1800))) return 0;
  if (!(await d.chain.hasCode())) return 0;
  if ((await d.chain.gas().catch(() => 0n)) < 20_000_000_000_000n) return 0;
  let written = 0;
  for (const a of await d.agents()) {
    if (written >= limit) break;
    if (!a.passport || !scorePublic(a) || !/^\d{1,30}$/.test(a.passport.id)) continue;
    const card = await hostedCard(d.store, a, now);
    if (card.value === null) continue;
    const h = await d.store.agentStats(a.id);
    const lastAt = Number(h.chainAt) || 0;
    const lastValue = Number(h.chainValue);
    if (lastAt && now - lastAt < WEEK && Math.abs(card.value - lastValue) < 25) continue;
    try {
      const tx = await d.chain.give(BigInt(a.passport.id), card.value, card.page, `https://www.thenomad.website/api/score/${a.id}`, cardHash(card));
      await d.store.setAgentStat(a.id, "chainTx", tx);
      await d.store.setAgentStat(a.id, "chainAt", String(now));
      await d.store.setAgentStat(a.id, "chainValue", String(card.value));
      written++;
    } catch {
      // Tried again on a later schedule.
    }
  }
  return written;
}
