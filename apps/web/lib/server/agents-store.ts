/** Where agents live between runs: Redis (the same store as credits). */
import { getAddress, type Address } from "viem";
import type { RedisLike } from "../redis";
import { hashToObject } from "../redis";
import { NOTES_KEPT, NOTES_SHOWN, RUNS_KEPT, type AgentRecord, type Move, type Position, type RunRecord } from "../agents/shared";

const AGENT = (id: string) => `nomad:agent:${id}`;
const OWNER = (a: Address) => `nomad:agents:owner:${a.toLowerCase()}`;
const ACCOUNT = (a: Address) => `nomad:agents:account:${a.toLowerCase()}`;
const DUE = "nomad:agents:due";
const MOVES = (id: string) => `nomad:agent:${id}:moves`;
const NOTES = (id: string) => `nomad:agent:${id}:notes`;
const POSITIONS = (id: string) => `nomad:agent:${id}:positions`;
const RUNS = (id: string) => `nomad:agent:${id}:runs`;
const PROOF = "nomad:proof:totals";

export function agentStore(redis: RedisLike) {
  const get = async (id: string): Promise<AgentRecord | null> => {
    const raw = await redis.cmd(["GET", AGENT(id)]);
    return typeof raw === "string" ? (JSON.parse(raw) as AgentRecord) : null;
  };
  return {
    get,
    async save(a: AgentRecord) {
      await redis.cmd(["SET", AGENT(a.id), JSON.stringify(a)]);
    },
    /** Registers a new agent; false when that id or wallet is already registered. */
    async create(a: AgentRecord) {
      const ok = await redis.cmd(["SET", AGENT(a.id), JSON.stringify(a), "NX"]);
      if (ok !== "OK") return false;
      const claimed = await redis.cmd(["SET", ACCOUNT(a.account), a.id, "NX"]);
      if (claimed !== "OK") {
        await redis.cmd(["DEL", AGENT(a.id)]);
        return false;
      }
      await redis.cmd(["SADD", OWNER(a.owner), a.id]);
      return true;
    },
    async ofOwner(owner: Address): Promise<AgentRecord[]> {
      const ids = ((await redis.cmd(["SMEMBERS", OWNER(owner)])) as string[] | null) ?? [];
      const out = await Promise.all(ids.map(get));
      return out.filter((a): a is AgentRecord => !!a).sort((x, y) => x.createdAt - y.createdAt);
    },
    async byAccount(account: Address): Promise<AgentRecord | null> {
      const id = await redis.cmd(["GET", ACCOUNT(account)]);
      return typeof id === "string" ? get(id) : null;
    },
    async schedule(id: string, at: number) {
      await redis.cmd(["ZADD", DUE, at, id]);
    },
    async unschedule(id: string) {
      await redis.cmd(["ZREM", DUE, id]);
    },
    async due(now: number, limit: number): Promise<string[]> {
      return ((await redis.cmd(["ZRANGEBYSCORE", DUE, "-inf", now, "LIMIT", 0, limit])) as string[] | null) ?? [];
    },
    async addMove(id: string, m: Move) {
      await redis.cmd(["LPUSH", MOVES(id), JSON.stringify(m)]);
      await redis.cmd(["LTRIM", MOVES(id), 0, 199]);
    },
    /** What the agent chose to remember, newest first. */
    async addNote(id: string, text: string) {
      await redis.cmd(["LPUSH", NOTES(id), JSON.stringify({ at: Date.now(), text })]);
      await redis.cmd(["LTRIM", NOTES(id), 0, NOTES_KEPT - 1]);
    },
    async notes(id: string, n = NOTES_SHOWN): Promise<{ at: number; text: string }[]> {
      const raw = (await redis.cmd(["LRANGE", NOTES(id), 0, n - 1])) as string[] | null;
      return (raw ?? []).map((r) => JSON.parse(r));
    },
    async moves(id: string, n = 20): Promise<Move[]> {
      const raw = ((await redis.cmd(["LRANGE", MOVES(id), 0, n - 1])) as string[] | null) ?? [];
      return raw.map((r) => JSON.parse(r) as Move);
    },
    /** The record of each run, newest first (the last RUNS_KEPT). */
    async addRun(id: string, r: RunRecord) {
      await redis.cmd(["LPUSH", RUNS(id), JSON.stringify(r)]);
      await redis.cmd(["LTRIM", RUNS(id), 0, RUNS_KEPT - 1]);
    },
    async runs(id: string, n = 10): Promise<RunRecord[]> {
      const raw = ((await redis.cmd(["LRANGE", RUNS(id), 0, n - 1])) as string[] | null) ?? [];
      return raw.map((r) => JSON.parse(r) as RunRecord);
    },
    async positions(id: string): Promise<Position[]> {
      const h = hashToObject(await redis.cmd(["HGETALL", POSITIONS(id)]));
      return Object.values(h).map((v) => JSON.parse(v) as Position);
    },
    async setPosition(id: string, p: Position) {
      await redis.cmd(["HSET", POSITIONS(id), getAddress(p.token).toLowerCase(), JSON.stringify(p)]);
    },
    async removePosition(id: string, token: Address) {
      await redis.cmd(["HDEL", POSITIONS(id), token.toLowerCase()]);
    },
    /** A short lock so two runner calls never run the same agents at once. */
    /** Adds to one agent's lifetime counts, which its Nomad Score reads. */
    async agentTally(id: string, fields: Record<string, number>) {
      for (const [k, v] of Object.entries(fields)) if (v) await redis.cmd(["HINCRBY", `nomad:agent:stats:${id}`, k, v]);
    },
    async agentStats(id: string): Promise<Record<string, string>> {
      return hashToObject(await redis.cmd(["HGETALL", `nomad:agent:stats:${id}`]));
    },
    async setAgentStat(id: string, key: string, value: string) {
      await redis.cmd(["HSET", `nomad:agent:stats:${id}`, key, value]);
    },
    /** Adds to Nomad's running totals (runs, actions, trades, checks by service), shown on Nomad Live and Economy. */
    async tally(fields: Record<string, number>) {
      for (const [k, v] of Object.entries(fields)) if (v) await redis.cmd(["HINCRBY", PROOF, k, v]);
      await redis.cmd(["HSETNX", PROOF, "since", String(Date.now())]);
    },
    async setSince(at: number) {
      await redis.cmd(["HSET", PROOF, "since", String(at)]);
    },
    async totals(): Promise<Record<string, string>> {
      const raw = (await redis.cmd(["HGETALL", PROOF])) as string[] | Record<string, string> | null;
      if (!raw) return {};
      if (!Array.isArray(raw)) return raw;
      const out: Record<string, string> = {};
      for (let i = 0; i + 1 < raw.length; i += 2) out[raw[i]] = raw[i + 1];
      return out;
    },
    async lock(name: string, seconds: number) {
      return (await redis.cmd(["SET", `nomad:lock:${name}`, String(Date.now()), "NX", "EX", seconds])) === "OK";
    },
    async unlock(name: string) {
      await redis.cmd(["DEL", `nomad:lock:${name}`]);
    },
    /** Adds one to a counter that expires, and returns its new value. */
    async count(key: string, ttlSeconds: number): Promise<number> {
      const n = Number(await redis.cmd(["INCR", `nomad:count:${key}`]));
      if (n === 1) await redis.cmd(["EXPIRE", `nomad:count:${key}`, ttlSeconds]);
      return n;
    },
    async cacheGet<T>(key: string): Promise<T | null> {
      const raw = await redis.cmd(["GET", `nomad:cache:${key}`]);
      return typeof raw === "string" ? (JSON.parse(raw) as T) : null;
    },
    async cacheSet(key: string, value: unknown, seconds: number) {
      await redis.cmd(["SET", `nomad:cache:${key}`, JSON.stringify(value), "EX", seconds]);
    },
    /** Agents waiting for their ERC-8004 identity, which the 15-minute schedule registers. */
    async queuePassport(id: string, on: boolean) {
      await redis.cmd([on ? "SADD" : "SREM", "nomad:agents:passports", id]);
    },
    async passportQueue(): Promise<string[]> {
      return ((await redis.cmd(["SMEMBERS", "nomad:agents:passports"])) as string[] | null) ?? [];
    },
    /** Agents with an open Longbow loan, which the 15-minute check looks after. */
    async watchLoan(id: string, on: boolean) {
      await redis.cmd([on ? "SADD" : "SREM", "nomad:agents:loans", id]);
    },
    async loanWatch(): Promise<string[]> {
      return ((await redis.cmd(["SMEMBERS", "nomad:agents:loans"])) as string[] | null) ?? [];
    }
  };
}

export type AgentStore = ReturnType<typeof agentStore>;
