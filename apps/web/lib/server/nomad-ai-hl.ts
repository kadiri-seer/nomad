/**
 * Nomad AI on Hyperliquid, run by Nomad's own runner (the 15-minute schedule), from Nomad AI's own Hyperliquid account.
 *
 * The account's key is made from the runner's secret and never stored or sent anywhere; its address is public. Once
 * the account holds USDC, Nomad AI trades every 30 minutes for its first two hours, then every 6 hours: each run it
 * closes anything held two days, then opens one position (4 USD of margin at up to 3x, isolated, with a take-profit
 * and a stop-loss Hyperliquid holds), at most 4 open at once and 8 trades a UTC day.
 */
import { concat, keccak256, toHex, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { AgentRecord } from "../agents/shared";
import { hlAccountUrl, hlRun, type HlApi } from "./hyperliquid";

export const NOMAD_AI_HL = {
  marginUsd: "4",
  tradesPerDay: 8,
  maxOpen: 4,
  /** Every 30 minutes for the first 2 hours after it is funded, then every 6 hours. */
  burstMs: 2 * 3_600_000,
  burstEveryMs: 30 * 60_000,
  everyMs: 6 * 3_600_000,
  /** Runs come on the 15-minute schedule: a little slack so a run 30 minutes later is not missed by seconds. */
  slackMs: 3 * 60_000,
  /** Below this the account is not funded yet (one trade's margin). */
  minUsd: 4
};

export const nomadAiHlKey = (secret: Hex) => keccak256(concat([secret, toHex("nomad-ai-hyperliquid")]));
export const nomadAiHlAddress = (secret: Hex) => privateKeyToAccount(nomadAiHlKey(secret)).address;

/** Nomad AI as the Hyperliquid runner sees it. */
export const NOMAD_AI_AGENT: AgentRecord = {
  id: "nomad-ai",
  name: "Nomad AI",
  template: "blank",
  limits: { perTradeUsd: NOMAD_AI_HL.marginUsd, tradesPerDay: NOMAD_AI_HL.tradesPerDay },
  runEveryHours: 6,
  status: "active",
  owner: "0x0000000000000000000000000000000000000000",
  signer: "0x0000000000000000000000000000000000000000",
  account: "0x0000000000000000000000000000000000000000",
  salt: "0",
  deferredAction: "0x",
  sessionAddress: "0x0000000000000000000000000000000000000000",
  sessionEntityId: 0,
  sessionDeadline: 0,
  packageHash: "0x",
  mintTx: "0x",
  createdAt: 0,
  venue: "hyperliquid",
  hlPerTradeUsd: NOMAD_AI_HL.marginUsd,
  instructions:
    "You are Nomad AI, a public demonstration agent. Trade actively but carefully: choose the market with the clearest direction among the most traded ones, follow the trend you see, and avoid paying high funding. Never chase a one-day pump."
};

export type NomadAiHlState = { fundedAt?: number; nextAt?: number; day?: string; used?: number; runs?: number };
export type NomadAiHlMove = { at: number; text: string; trade?: boolean };

type Cache = { cacheGet<T>(key: string): Promise<T | null>; cacheSet(key: string, value: unknown, seconds: number): Promise<void>; lock(name: string, seconds: number): Promise<boolean>; unlock(name: string): Promise<void> };
const YEAR = 365 * 86_400;
const STATE = "nomad-ai-hl:state";
const MOVES = "nomad-ai-hl:moves";
const OPENED = "nomad-ai-hl:opened";

export async function nomadAiHlMoves(cache: Pick<Cache, "cacheGet">) {
  return (await cache.cacheGet<NomadAiHlMove[]>(MOVES)) ?? [];
}
export async function nomadAiHlState(cache: Pick<Cache, "cacheGet">) {
  return (await cache.cacheGet<NomadAiHlState>(STATE)) ?? {};
}

/** One look from the schedule: runs Nomad AI on Hyperliquid when its time has come. Returns what it did. */
export async function nomadAiHlTick(d: { cache: Cache; api: HlApi; secret: Hex; now: number; ask: ((prompt: string, system: string) => Promise<string | null>) | null }) {
  const state = await nomadAiHlState(d.cache);
  if (state.nextAt && d.now < state.nextAt) return { ran: false as const, why: "not due" };
  if (!(await d.cache.lock("nomad-ai-hl", 300))) return { ran: false as const, why: "running" };
  try {
    const key = nomadAiHlKey(d.secret);
    const user = privateKeyToAccount(key).address;
    const s = await d.api.state(user);
    const moves = await nomadAiHlMoves(d.cache);
    const add = async (text: string, trade?: boolean) => {
      moves.unshift({ at: d.now, text, ...(trade ? { trade: true } : {}) });
      await d.cache.cacheSet(MOVES, moves.slice(0, 40), YEAR);
    };
    if (!state.fundedAt) {
      if (s.accountValue < NOMAD_AI_HL.minUsd && !s.positions.some((p) => p.size !== 0)) {
        await d.cache.cacheSet(STATE, { ...state, nextAt: d.now + 5 * 60_000 }, YEAR);
        return { ran: false as const, why: "not funded" };
      }
      state.fundedAt = d.now;
      await add(`Its Hyperliquid account was funded with $${s.accountValue.toFixed(2)}. It starts trading now.`);
    }
    const day = new Date(d.now).toISOString().slice(0, 10);
    if (state.day !== day) {
      state.day = day;
      state.used = 0;
    }
    const lines: string[] = [];
    await hlRun(NOMAD_AI_AGENT, {
      api: d.api,
      secret: d.secret,
      key,
      user,
      now: d.now,
      maxOpen: NOMAD_AI_HL.maxOpen,
      note: async (text, extra) => {
        lines.push(text);
        await add(text, extra?.trade);
      },
      ask: d.ask,
      builderActive: async () => false,
      opened: {
        get: async () => (await d.cache.cacheGet<Record<string, number>>(OPENED)) ?? {},
        set: (v) => d.cache.cacheSet(OPENED, v, YEAR)
      },
      trades: { used: state.used ?? 0, limit: NOMAD_AI_HL.tradesPerDay, take: () => void (state.used = (state.used ?? 0) + 1) }
    }).catch(async (e) => {
      const text = `Hyperliquid did not answer this run (${String((e as Error).message ?? e).replace(/https?:\/\/\S+/g, "").slice(0, 140)}). It tries again next run.`;
      lines.push(text);
      await add(text);
    });
    const every = d.now < state.fundedAt + NOMAD_AI_HL.burstMs ? NOMAD_AI_HL.burstEveryMs : NOMAD_AI_HL.everyMs;
    state.nextAt = d.now + every - NOMAD_AI_HL.slackMs;
    state.runs = (state.runs ?? 0) + 1;
    await d.cache.cacheSet(STATE, state, YEAR);
    return { ran: true as const, lines, account: hlAccountUrl(user) };
  } finally {
    await d.cache.unlock("nomad-ai-hl");
  }
}
