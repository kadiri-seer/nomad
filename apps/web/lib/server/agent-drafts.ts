/**
 * Drafts from `nomad deploy`: an agent someone has elsewhere, prepared on their computer (secrets already removed),
 * kept for 24 hours under an unguessable id until they create it on their account page. A draft is only words and
 * a list of tool names: it creates, pays and signs nothing.
 */
import { randomBytes } from "node:crypto";
import { scanText } from "@nomad/security";
import type { RedisLike } from "../redis";
import { MAX_PER_TRADE_USD, MAX_TRADES_PER_DAY, RUN_EVERY_HOURS_CUSTOM } from "../agents/shared";
import { validHash } from "./terminal";

export type AgentDraft = {
  v: 1;
  name: string;
  template: "blank" | "researcher" | "trader" | "stocks";
  instructions: string;
  trimmed: boolean;
  from: string;
  cloud: string[];
  local: string[];
  at: number;
  /** From Nomad Live: the cloned agent's limits and the services it uses, for the person cloning it to check. */
  limits?: { perTradeUsd: string; tradesPerDay: number; runEveryHours?: number };
  stack?: string[];
  /** From `nomad deploy`: services its local tools match that hosted agents can connect on the account page. */
  suggest?: string[];
  /** From `nomad deploy`: the hash of the terminal's secret, and the computer's name, for linking the terminal. */
  link?: string;
  device?: string;
};

export const DRAFT_TTL_SECONDS = 24 * 3600;
const KEY = (id: string) => `nomad:agent-draft:${id}`;
const plain = (s: unknown, max: number) => (typeof s === "string" ? s.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").trim().slice(0, max) : "");
const names = (v: unknown) => (Array.isArray(v) ? v.map((x) => plain(x, 64)).filter(Boolean).slice(0, 40) : []);

/** Limits a draft from the command line suggests (from Nomad Guard, and how often to run), within what agents allow. */
function limitsFrom(v: unknown): AgentDraft["limits"] | null {
  if (!v || typeof v !== "object") return null;
  const l = v as Record<string, unknown>;
  const per = Number(l.perTradeUsd);
  const day = Number(l.tradesPerDay);
  const every = Number(l.runEveryHours);
  const okEvery = (RUN_EVERY_HOURS_CUSTOM as readonly number[]).includes(every);
  if (!Number.isFinite(per) && !Number.isFinite(day) && !okEvery) return null;
  return {
    perTradeUsd: (Number.isFinite(per) ? Math.min(MAX_PER_TRADE_USD, Math.max(0.1, per)) : 0.3).toFixed(2),
    tradesPerDay: Number.isFinite(day) ? Math.min(MAX_TRADES_PER_DAY, Math.max(1, Math.floor(day))) : 3,
    ...(okEvery ? { runEveryHours: every } : {})
  };
}

export class DraftError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

/** Checks a draft from the command line: its shape, no secrets, and no planted orders. */
export async function checkDraft(b: Record<string, unknown>, venin: (path: string, text: string) => Promise<number>, now = Date.now()): Promise<AgentDraft> {
  if (b.v !== 1) throw new DraftError(400, "Update Nomad (nomad update) and try again.");
  const name = plain(b.name, 64);
  if (!name) throw new DraftError(400, "The agent has no name.");
  const instructions = typeof b.instructions === "string" ? b.instructions.replace(/\r\n/g, "\n").trim() : "";
  if (instructions.length > 4000) throw new DraftError(400, "The instructions are longer than 4,000 characters.");
  if (scanText(`${name}\n${instructions}`, "draft.md").length) throw new DraftError(400, "The draft contains what looks like a key or secret, so it was not kept. Remove it from the agent and try again.");
  if (instructions && (await venin("deploy/instructions.md", instructions).catch(() => 0)) > 0) throw new DraftError(400, "Venin found what look like planted orders in this agent's instructions, so it was not kept.");
  return {
    v: 1,
    name,
    template: b.template === "blank" ? "blank" : "researcher",
    instructions,
    trimmed: b.trimmed === true,
    from: plain(b.from, 40) || "your agent",
    cloud: names(b.cloud),
    local: names(b.local),
    ...(limitsFrom(b.limits) ? { limits: limitsFrom(b.limits)! } : {}),
    ...(names(b.suggest).length ? { suggest: names(b.suggest).slice(0, 12) } : {}),
    ...(validHash(b.link) ? { link: b.link, device: plain(b.device, 40) || "a computer" } : {}),
    at: now
  };
}

export function draftStore(redis: RedisLike) {
  return {
    async put(d: AgentDraft): Promise<string> {
      const id = randomBytes(18).toString("base64url");
      await redis.cmd(["SET", KEY(id), JSON.stringify(d), "EX", DRAFT_TTL_SECONDS]);
      return id;
    },
    async get(id: string): Promise<AgentDraft | null> {
      if (!/^[A-Za-z0-9_-]{16,64}$/.test(id)) return null;
      const raw = await redis.cmd(["GET", KEY(id)]);
      return typeof raw === "string" ? (JSON.parse(raw) as AgentDraft) : null;
    }
  };
}
