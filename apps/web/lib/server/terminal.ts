/**
 * The terminal link: after `nomad deploy`, the computer that ran it can follow and steer the agent it became, if its
 * creator linked it when creating the agent (and until they unlink it).
 *
 * The terminal keeps a random secret on its own computer; Nomad keeps only its SHA-256 hash, on the agent and in an
 * index from the hash to the agent. With the secret, the terminal can read the agent's recent runs, replace its
 * instructions (checked for secrets and by Venin, as on the account page) and give it a one-off task for its next
 * run. It can't change limits, schedules, accounts or money, and every change it makes is in the agent's moves.
 */
import { createHash } from "node:crypto";
import { scanText } from "@nomad/security";
import type { AgentRecord, RunRecord } from "../agents/shared";
import { INSTRUCTIONS_MAX } from "../agents/shared";
import type { RedisLike } from "../redis";
import type { AgentStore } from "./agents-store";
import { scorePage } from "../score/shared";

export const TASK_MAX = 2000;
export const TASK_TTL_S = 7 * 86400;
const INDEX = (hash: string) => `nomad:agent:terminal:${hash}`;
export const taskKey = (id: string) => `terminal-task:${id}`;
export type TerminalTask = { text: string; at: number; device: string };

export const terminalHash = (secret: string) => createHash("sha256").update(secret).digest("hex");
export const validHash = (h: unknown): h is string => typeof h === "string" && /^[a-f0-9]{64}$/.test(h);
const plain = (s: string) => s.replace(/\r\n/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").trim();

export class TerminalError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export function terminalLinks(redis: RedisLike, store: AgentStore) {
  return {
    /** Links the terminal whose secret hashes to `hash` to the agent (one terminal per agent; a new link replaces it). */
    async link(a: AgentRecord, hash: string, device: string, now = Date.now()) {
      if (!validHash(hash)) return;
      if (a.terminal) await redis.cmd(["DEL", INDEX(a.terminal.hash)]);
      a.terminal = { hash, device: plain(device).slice(0, 40) || "a computer", at: now };
      await redis.cmd(["SET", INDEX(hash), a.id]);
      await store.save(a);
      await store.addMove(a.id, { at: now, text: `Its creator linked the terminal on ${a.terminal.device} that deployed it: it can see its runs and send it instructions and tasks.` });
    },
    async unlink(a: AgentRecord, now = Date.now()) {
      if (!a.terminal) return;
      await redis.cmd(["DEL", INDEX(a.terminal.hash)]);
      const device = a.terminal.device;
      delete a.terminal;
      await store.save(a);
      await store.addMove(a.id, { at: now, text: `Its creator unlinked the terminal on ${device}.` });
    },
    /** The agent a terminal's secret is linked to, or null. */
    async agentFor(secret: string): Promise<AgentRecord | null> {
      if (typeof secret !== "string" || secret.length < 32 || secret.length > 128) return null;
      const hash = terminalHash(secret);
      const id = (await redis.cmd(["GET", INDEX(hash)])) as string | null;
      if (!id) return null;
      const a = await store.get(id).catch(() => null);
      return a?.terminal?.hash === hash ? a : null;
    }
  };
}

/** What the terminal sees: the agent, its next run, and its recent runs' lines (newest first). */
export async function terminalStatus(store: AgentStore, a: AgentRecord, runs = 10) {
  const kept = await store.runs(a.id, Math.max(1, Math.min(30, runs))).catch(() => [] as RunRecord[]);
  const task = await store.cacheGet<TerminalTask>(taskKey(a.id)).catch(() => null);
  return {
    linked: true as const,
    agent: { id: a.id, name: a.name, template: a.template, status: a.status, runEveryHours: a.runEveryHours, lastRunAt: a.lastRunAt ?? null, limits: a.limits, wallet: a.account, live: !!a.live, page: "https://www.thenomad.website/account", score: scorePage(a.id) },
    task: task ? { text: task.text.slice(0, 200), at: task.at } : null,
    runs: kept.map((r) => ({ at: r.startedAt, lines: r.lines.slice(0, 12).map((l) => l.slice(0, 400)), txs: r.txs.slice(0, 6), calls: r.calls.length, blocked: r.calls.filter((c) => c.blocked).length }))
  };
}

type Venin = (path: string, text: string) => Promise<number>;

/** Replaces the agent's instructions from its terminal, with the account page's checks. */
export async function terminalInstructions(store: AgentStore, a: AgentRecord, raw: unknown, venin: Venin, now = Date.now()) {
  if (a.template === "trader") throw new TerminalError(400, "A Trader follows Nomad's trading rules and has no instructions to change.");
  const text = typeof raw === "string" ? plain(raw) : "";
  if (!text || text.length > INSTRUCTIONS_MAX) throw new TerminalError(400, `Instructions must be 1 to ${INSTRUCTIONS_MAX.toLocaleString("en-US")} characters.`);
  if (scanText(text, "instructions.md").length) throw new TerminalError(400, "These instructions contain what looks like a key or secret, so they were not saved.");
  if ((await venin(`agents/${a.id}/instructions.md`, text).catch(() => 0)) > 0) throw new TerminalError(400, "Venin found what look like planted orders in these instructions, so they were not saved.");
  if (a.instructions === text) return { changed: false };
  a.instructions = text;
  await store.save(a);
  await store.addMove(a.id, { at: now, text: `Its instructions were updated from its linked terminal on ${a.terminal?.device ?? "a computer"}.` });
  return { changed: true };
}

/** A one-off task for the agent's next run, which is moved up to now. */
export async function terminalTask(store: AgentStore, a: AgentRecord, raw: unknown, venin: Venin, now = Date.now()) {
  if (a.template === "trader") throw new TerminalError(400, "A Trader follows Nomad's trading rules and doesn't take tasks. Give tasks to an agent with its own instructions or a Researcher.");
  if (a.status !== "active") throw new TerminalError(400, "The agent is paused. Resume it on your account page first.");
  const text = typeof raw === "string" ? plain(raw) : "";
  if (!text || text.length > TASK_MAX) throw new TerminalError(400, `A task must be 1 to ${TASK_MAX.toLocaleString("en-US")} characters.`);
  if (scanText(text, "task.md").length) throw new TerminalError(400, "The task contains what looks like a key or secret, so it was not sent.");
  if ((await venin(`agents/${a.id}/task.md`, text).catch(() => 0)) > 0) throw new TerminalError(400, "Venin found what look like planted orders in this task, so it was not sent.");
  const device = a.terminal?.device ?? "a computer";
  await store.cacheSet(taskKey(a.id), { text, at: now, device } satisfies TerminalTask, TASK_TTL_S);
  await store.schedule(a.id, now);
  await store.addMove(a.id, { at: now, text: `It was given a task from its linked terminal on ${device}, for its next run: ${text.replace(/\s+/g, " ").slice(0, 160)}${text.length > 160 ? "..." : ""}` });
  return { queued: true };
}

/** The task as its run reads it, ahead of its standing instructions. */
export const taskText = (t: TerminalTask) =>
  `A task from your owner, sent from their terminal for this run (do it first, within your limits and rules; you don't have their files):\n${t.text.slice(0, TASK_MAX)}`;
