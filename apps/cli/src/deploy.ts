/**
 * nomad deploy: turn an agent you already have (Claude Code, OpenClaw, Codex, Hermes and the rest) into an agent
 * that runs on Nomad around the clock, with its own wallet and limits.
 *
 * The command only prepares a draft: the agent's name, its instructions (persona, instructions and what its skills
 * are for) and which of its tools Nomad's cloud agents can also use. Secrets were already removed when the agent was
 * read, and are removed again here; keys, sign-ins and local files never leave this computer. The draft is kept on
 * Nomad for 24 hours under an unguessable link, and the person creates the agent from it on their account page,
 * where they choose its type and limits, sign and pay. Nothing is created or paid from here.
 */
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { redactText } from "@nomad/security";
import { nomadHome } from "@nomad/core/node";
import { knownServerId } from "@nomad/adapters";
import type { AgentDocument } from "@nomad/schema";

export const DEFAULT_SITE = "https://www.thenomad.website";
/** As many characters of instructions as an agent on Nomad keeps. */
export const MAX_DEPLOY_INSTRUCTIONS = 4000;

/** Services agents on Nomad can use in the cloud, by Nomad's id for the server. */
const CLOUD_TOOLS: Record<string, string> = {
  hey: "HEY Research",
  zolva: "Zolva",
  qhooks: "QHooks",
  stoa: "Stoa",
  rushr: "Rushr",
  hedgehood: "Hedgehood",
  priors: "Priors",
  oddsengine: "OddsEngine",
  bull: "Bull",
  zerolux: "Zero Lux"
};
/** Services hosted agents connect on the account page instead (a sign-in or key stays with Nomad, not in the draft). */
const ACCOUNT_SERVICES: Record<string, string> = {
  "robinhood-trading": "Robinhood",
  coinbase: "Coinbase",
  binance: "Binance",
  "public-com": "Public",
  ibkr: "Interactive Brokers",
  liquid: "Liquid",
  raeto: "Raeto",
  "tokyo-futuro": "Tokyo Futuro",
  longbow: "Longbow"
};
/** Servers that trade or move money: an agent that uses them is set up as one with its own instructions, which can trade. */
const TRADING = new Set(["rushr", "qhooks", "stoa", "oak", "zolva", "hedgehood", "robinhood-trading", "virtuals"]);

export type DeployDraft = {
  v: 1;
  name: string;
  /** "blank" (its own instructions, may trade within its limits) or "researcher" (reports only, never trades). */
  template: "blank" | "researcher";
  instructions: string;
  /** True when the instructions were longer than an agent on Nomad keeps and were shortened. */
  trimmed: boolean;
  /** The app it came from, as people know it. */
  from: string;
  /** Its tools that agents on Nomad can also use. */
  cloud: string[];
  /** Its tools that stay on this computer (local programs, keys, other services). */
  local: string[];
  /** Its tools that hosted agents connect on the account page instead. */
  suggest?: string[];
  /** Limits to start from: from Nomad Guard when it is set up here, and how often to run. */
  limits?: { perTradeUsd: string; tradesPerDay: number; runEveryHours?: number };
  /** The hash of this terminal's secret (the secret stays here), and this computer's name. */
  link?: string;
  device?: string;
};

/** Shortens text to at most `max` characters at the end of a paragraph or sentence where it can. */
function shorten(text: string, max: number): { text: string; trimmed: boolean } {
  if (text.length <= max) return { text, trimmed: false };
  const cut = text.slice(0, max);
  const at = Math.max(cut.lastIndexOf("\n\n"), cut.lastIndexOf(". ") + 1);
  return { text: (at > max * 0.6 ? cut.slice(0, at) : cut).trimEnd(), trimmed: true };
}

/** The draft for an agent: what it is told, what it can use in the cloud, and what stays here. */
export function deployDraft(doc: AgentDocument, from: string): DeployDraft {
  const parts: string[] = [];
  const persona = doc.identity?.persona?.trim();
  if (persona) parts.push(persona);
  for (const i of doc.instructions ?? []) {
    const body = i.content.trim();
    if (body) parts.push(i.title ? `## ${i.title}\n\n${body}` : body);
  }
  const skills = (doc.skills ?? []).filter((s) => s.name);
  if (skills.length) parts.push(`## Skills it had in ${from}\n\n${skills.map((s) => `- ${s.name}${s.description ? `: ${s.description.replace(/\s+/g, " ").slice(0, 200)}` : ""}`).join("\n")}`);
  const joined = redactText(parts.join("\n\n").replace(/\n{3,}/g, "\n\n").trim()).text;
  const { text, trimmed } = shorten(joined, MAX_DEPLOY_INSTRUCTIONS);

  const cloud = new Set<string>();
  const local = new Set<string>();
  const suggest = new Set<string>();
  let trades = false;
  for (const t of doc.tools ?? []) {
    const id = knownServerId(t);
    if (id && TRADING.has(id)) trades = true;
    if (id && CLOUD_TOOLS[id]) cloud.add(CLOUD_TOOLS[id]);
    else if (id && ACCOUNT_SERVICES[id]) suggest.add(ACCOUNT_SERVICES[id]);
    else local.add(t.name);
  }
  return {
    v: 1,
    name: (doc.identity?.name || doc.name).trim().slice(0, 64) || "My agent",
    template: trades ? "blank" : "researcher",
    instructions: text,
    trimmed,
    from,
    cloud: [...cloud].sort(),
    local: [...local].sort(),
    ...(suggest.size ? { suggest: [...suggest].sort() } : {})
  };
}

/** How often an agent on Nomad can run, in hours. */
export const RUN_EVERY = [0.25, 1, 3, 6, 12, 24];
/** Agents on Nomad allow at most this much a trade and this many trades a day. */
export const CLOUD_MAX = { perTradeUsd: 50, tradesPerDay: 10 };

/** Limits for the draft: Nomad Guard's per-action and actions-a-day limits, kept within what agents on Nomad allow. */
export function deployLimits(guard: { perActionUsd: number; actionsPerDay: number } | null, every?: number): DeployDraft["limits"] | undefined {
  if (!guard && every === undefined) return undefined;
  const per = guard ? Math.min(CLOUD_MAX.perTradeUsd, Math.max(0.1, guard.perActionUsd)) : 0.3;
  const day = guard ? Math.min(CLOUD_MAX.tradesPerDay, Math.max(1, Math.floor(guard.actionsPerDay))) : 3;
  return { perTradeUsd: per.toFixed(2), tradesPerDay: day, ...(every !== undefined ? { runEveryHours: every } : {}) };
}

// ---- The terminal link --------------------------------------------------------------------------------------------

/** What this computer keeps about an agent it deployed: its secret stays in this file, readable only by you. */
export type CloudLink = { name: string; from: string; site: string; secret: string; draft: string; at: string };
export const cloudDir = () => join(nomadHome(), "cloud");
const slug = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "agent";

export function newSecret() {
  const secret = randomBytes(32).toString("base64url");
  return { secret, hash: createHash("sha256").update(secret).digest("hex"), device: hostname().slice(0, 40) || "a computer" };
}

export function saveLink(l: CloudLink): string {
  mkdirSync(cloudDir(), { recursive: true, mode: 0o700 });
  const file = join(cloudDir(), `${slug(l.name)}.json`);
  writeFileSync(file, `${JSON.stringify(l, null, 2)}\n`, { mode: 0o600 });
  try {
    chmodSync(file, 0o600);
  } catch {
    // Windows keeps the file in your user folder.
  }
  return file;
}

export function readLinks(): CloudLink[] {
  if (!existsSync(cloudDir())) return [];
  const out: CloudLink[] = [];
  for (const f of readdirSync(cloudDir()).filter((x) => x.endsWith(".json")).sort()) {
    try {
      const l = JSON.parse(readFileSync(join(cloudDir(), f), "utf8")) as CloudLink;
      if (typeof l.secret === "string" && typeof l.name === "string" && typeof l.site === "string") out.push(l);
    } catch {
      // Not one of ours.
    }
  }
  return out;
}

/** The linked agent a command means: the one named, or the only one. */
export function pickLink(links: CloudLink[], name?: string): CloudLink | { error: string } {
  if (!links.length) return { error: "No agent was deployed from this computer yet. Run nomad deploy first." };
  if (name) {
    const n = name.toLowerCase();
    const hit = links.find((l) => l.name.toLowerCase() === n) ?? links.find((l) => slug(l.name) === slug(name));
    return hit ?? { error: `No agent named "${name}" was deployed from this computer. Deployed here: ${links.map((l) => l.name).join(", ")}.` };
  }
  if (links.length > 1) return { error: `More than one agent was deployed from this computer (${links.map((l) => l.name).join(", ")}). Name one with --agent-name.` };
  return links[0];
}

export type TerminalStatus = {
  linked: boolean;
  note?: string;
  agent?: { id: string; name: string; template: string; status: string; runEveryHours: number; lastRunAt: number | null; limits: { perTradeUsd: string; tradesPerDay: number }; wallet: string; live: boolean; page: string; score: string };
  task?: { text: string; at: number } | null;
  runs?: { at: number; lines: string[]; txs: string[]; calls: number; blocked: number }[];
};

/** Calls the agent's terminal link on Nomad with this computer's secret. */
export async function terminalCall<T = Record<string, unknown>>(link: CloudLink, body: Record<string, unknown>, fetchImpl: typeof fetch = fetch): Promise<T> {
  const r = await fetchImpl(`${link.site}/api/agents/terminal`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${link.secret}` }, body: JSON.stringify(body), signal: AbortSignal.timeout(30_000) });
  const j = (await r.json().catch(() => ({}))) as T & { error?: string };
  if (!r.ok) throw new Error(j.error ?? `Nomad did not answer (${r.status}).`);
  return j;
}

/** The task a cloud agent gets from a coding session: the goal, the user's later directions and where it stopped. */
export function cloudTask(s: { asks: string[]; todos: { text: string; status: string }[]; last: string | null }, max = 2000): string {
  const goal = s.asks.find((a) => a.split(/\s+/).length >= 4) ?? s.asks[0] ?? "";
  const later = s.asks.slice(s.asks.indexOf(goal) + 1).slice(-5);
  const left = s.todos.filter((t) => t.status !== "done").map((t) => t.text);
  const parts = [`Goal: ${goal.replace(/\s+/g, " ").trim()}`];
  if (later.length) parts.push(`Later directions (later ones win):\n${later.map((a) => `- ${a.replace(/\s+/g, " ").trim().slice(0, 300)}`).join("\n")}`);
  if (left.length) parts.push(`Left to do:\n${left.slice(0, 8).map((t) => `- ${t}`).join("\n")}`);
  if (s.last) parts.push(`Where it stopped: ${s.last.replace(/\s+/g, " ").trim().slice(0, 400)}`);
  const text = redactText(parts.join("\n\n")).text;
  return text.length > max ? `${text.slice(0, max - 3).trimEnd()}...` : text;
}

/** Sends the draft to Nomad and returns the link that opens it on the account page. */
export async function uploadDraft(draft: DeployDraft, site = DEFAULT_SITE, fetchImpl: typeof fetch = fetch): Promise<{ id: string; url: string }> {
  const r = await fetchImpl(`${site}/api/agents/draft`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(draft), signal: AbortSignal.timeout(20_000) });
  const j = (await r.json().catch(() => ({}))) as { id?: string; error?: string };
  if (!r.ok || typeof j.id !== "string" || !/^[A-Za-z0-9_-]{16,64}$/.test(j.id)) throw new Error(j.error ?? `Nomad did not take the draft (${r.status}).`);
  return { id: j.id, url: `${site}/account?deploy=${j.id}` };
}
