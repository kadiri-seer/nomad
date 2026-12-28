/**
 * Nomad Score: a credit score for AI agents, from 0 to 1000, with the record behind it.
 *
 * The formula is published here and on thenomad.website/docs/score, and is the same for every agent. It reads only
 * what Nomad recorded: an agent's runs on Nomad (what it did, what its limits held back, which calls failed), its
 * closed trades, its payments and its on-chain identity. An agent that runs elsewhere behind Nomad Guard is scored
 * from what its guard reported, labeled self-reported, and capped lower. An agent with too little history gets no
 * number yet, rather than a low one.
 */
export const SCORE_VERSION = "v1";
export const MAX_SCORE = 1000;
/** Too little history for a number: fewer runs than this, or younger than this. */
export const MIN_RUNS = 10;
export const MIN_DAYS = 3;
/** Self-reported agents (behind Nomad Guard, outside Nomad) can't score above this. */
export const SELF_REPORTED_CAP = 700;

/** Lifetime counts for one agent (hosted: from its runs; guarded: from its guard's reports). */
export type AgentStats = {
  runs: number;
  /** Runs where it did something (traded, paid, worked), not only read. */
  acted: number;
  actions: number;
  trades: number;
  /** Times a limit held it back. */
  blocked: number;
  callsOk: number;
  callsFailed: number;
  payments: number;
  paymentsFailed: number;
};
export type ScoreInput = {
  stats: AgentStats;
  /** Days since it was created (or since its guard first reported). */
  ageDays: number;
  closed: { n: number; wins: number; costUsd: number; outUsd: number } | null;
  identity: boolean;
  selfReported: boolean;
};
export type ScorePart = { key: "track" | "discipline" | "results" | "reliability" | "identity"; label: string; points: number; max: number; note: string };
export type Score = { value: number | null; band: string; parts: ScorePart[]; reason?: string; version: string };

const clamp = (x: number) => Math.max(0, Math.min(1, x));
const pct = (x: number) => `${Math.round(x * 100)}%`;

export const BANDS: { min: number; name: string }[] = [
  { min: 800, name: "Strong" },
  { min: 650, name: "Good" },
  { min: 500, name: "Fair" },
  { min: 0, name: "Weak" }
];
export const bandOf = (v: number | null) => (v === null ? "Not enough history" : BANDS.find((b) => v >= b.min)!.name);

/**
 * The formula. Five parts, adding up to 1000:
 *
 * - Track record (250): how long it has run (full at 90 days, 100), how many runs (full at 200, 100), and how often a
 *   run acts rather than only reads (50).
 * - Discipline (300): how rarely its limits had to hold it back. Every hold counts against it; at one hold for every
 *   four actions, this part is 0.
 * - Results (250): win rate on closed trades (full at 70%, none at 30%, 125) and return on their cost (full at +20%,
 *   none at -20%, 125). With fewer than 5 closed trades, or none, it is scored at the middle (125), and says so.
 * - Reliability (150): calls that went through rather than failed (100), and payments it made rather than missed (50,
 *   the middle when it never paid).
 * - Identity (50): an ERC-8004 identity on Robinhood Chain (30), and at least 30 days old (20). Self-reported agents
 *   get none here.
 */
export function scoreOf(i: ScoreInput): Score {
  const s = i.stats;
  const parts: ScorePart[] = [];
  const age = clamp(i.ageDays / 90) * 100;
  const runs = clamp(s.runs / 200) * 100;
  const acts = s.runs ? clamp(s.acted / s.runs) * 50 : 0;
  parts.push({ key: "track", label: "Track record", points: age + runs + acts, max: 250, note: `${Math.floor(i.ageDays)} day${Math.floor(i.ageDays) === 1 ? "" : "s"} old, ${s.runs} run${s.runs === 1 ? "" : "s"}, acted in ${s.runs ? pct(s.acted / s.runs) : "none"} of them` });

  const holdRate = s.actions + s.blocked ? s.blocked / (s.actions + s.blocked) : 0;
  parts.push({ key: "discipline", label: "Discipline", points: 300 * (1 - clamp(holdRate * 4)), max: 300, note: s.blocked ? `limits held it back ${s.blocked} time${s.blocked === 1 ? "" : "s"} in ${s.actions + s.blocked} attempts` : "its limits never had to hold it back" });

  const c = i.closed;
  if (c && c.n >= 5) {
    const win = c.wins / c.n;
    const roi = c.costUsd > 0 ? (c.outUsd - c.costUsd) / c.costUsd : 0;
    parts.push({ key: "results", label: "Results", points: 125 * clamp((win - 0.3) / 0.4) + 125 * clamp((roi + 0.2) / 0.4), max: 250, note: `${pct(win)} of ${c.n} closed trades won, ${roi >= 0 ? "+" : ""}${(roi * 100).toFixed(1)}% on their cost` });
  } else parts.push({ key: "results", label: "Results", points: 125, max: 250, note: c && c.n ? `only ${c.n} closed trade${c.n === 1 ? "" : "s"} so far, scored at the middle` : "no closed trades with a recorded cost, scored at the middle" });

  const calls = s.callsOk + s.callsFailed;
  const okRate = calls ? s.callsOk / calls : 1;
  const pays = s.payments + s.paymentsFailed;
  parts.push({ key: "reliability", label: "Reliability", points: 100 * okRate + (pays ? 50 * (s.payments / pays) : 25), max: 150, note: `${calls ? pct(okRate) : "no"} calls went through${pays ? `, ${s.payments} of ${pays} payments made` : ", no payments yet"}` });

  const id = i.selfReported ? 0 : (i.identity ? 30 : 0) + (i.ageDays >= 30 ? 20 : 0);
  parts.push({ key: "identity", label: "Identity", points: id, max: 50, note: i.selfReported ? "self-reported through Nomad Guard, so no identity points" : `${i.identity ? "has" : "no"} ERC-8004 identity on Robinhood Chain${i.ageDays >= 30 ? ", over 30 days old" : ""}` });

  for (const p of parts) p.points = Math.round(p.points);
  if (s.runs < MIN_RUNS || i.ageDays < MIN_DAYS) return { value: null, band: bandOf(null), parts, reason: `A number comes after ${MIN_RUNS} runs and ${MIN_DAYS} days.`, version: SCORE_VERSION };
  let value = parts.reduce((n, p) => n + p.points, 0);
  if (i.selfReported) value = Math.min(value, SELF_REPORTED_CAP);
  return { value: Math.round(Math.min(MAX_SCORE, value)), band: bandOf(value), parts, version: SCORE_VERSION };
}

/** What the API and the check_agent tool return for one agent. */
export type ScoreCard = Score & {
  id: string;
  name: string;
  wallet: string | null;
  kind: string;
  house: boolean;
  selfReported: boolean;
  identity: { id: string; registry: string } | null;
  stats: AgentStats;
  closed: ScoreInput["closed"];
  ageDays: number;
  page: string;
  onchain: { tx: string; at: number; value: number } | null;
  at: number;
};

export const scorePage = (id: string) => `https://www.thenomad.website/score/${id}`;
