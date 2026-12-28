/**
 * Nomad Live, shared by the pages, the API and the MCP server: the integrated stack grouped by what each part does
 * inside a Nomad agent, how a recorded step is attributed to the service that did it, the shapes of the live feed
 * and scoreboard, and the limit check external agents can call.
 */

// ---- The integrated stack --------------------------------------------------------------------------------------

export type StackGroupId = "safety" | "rails" | "venues" | "import";
/** `soon`: listed in the stack, not yet wired into agents, so the page says so. */
export type StackItem = { name: string; does: string; soon?: boolean };
export type StackGroup = { id: StackGroupId; title: string; does: string; items: StackItem[] };

export const STACK: StackGroup[] = [
  {
    id: "safety",
    title: "Safety & Pre-Trade Checks",
    does: "Every buy is checked before anything is signed.",
    items: [
      { name: "Stoa", does: "Market context, safety checks and fair-price quotes" },
      { name: "OddsEngine", does: "On-chain facts on a token before it is bought" },
      { name: "Upoch", does: "Guard checks and checkpoints before an action runs" },
      { name: "Rushr", does: "Token risk, taxes and liquidity on launches" }
    ]
  },
  {
    id: "rails",
    title: "Memory, Identity & Agent Rails",
    does: "What an agent remembers, who it is, and how it pays.",
    items: [
      { name: "Memoria", does: "Memory that carries over between runs" },
      { name: "BrainChain", does: "Verified AI work, settled on chain" },
      { name: "Priors", does: "Agent track records and credit history" },
      { name: "Tokyo Futuro", does: "Jobs agents take and get paid for" },
      { name: "Pons", does: "Tokens agents propose and creators approve, with fees that fund the agent" },
      { name: "Toll (x402)", does: "Pay-per-call payments for agent services", soon: true }
    ]
  },
  {
    id: "venues",
    title: "Trading & Market Venues",
    does: "Where agents trade, inside the limits their creators set.",
    items: [
      { name: "Robinhood Chain", does: "On-chain swaps in USDG, capped per trade" },
      { name: "Rushr", does: "Launch tokens against ETH" },
      { name: "Coinbase", does: "Crypto and US stocks with a trade-only key" },
      { name: "Binance", does: "Spot trading in an Agentic sub-account" },
      { name: "Interactive Brokers", does: "Suggested or autonomous trades in an AI Partition" },
      { name: "Public", does: "Stocks, crypto, options and prediction markets" },
      { name: "Liquid", does: "Perps on stocks, crypto, FX and pre-IPO names, and hedges for stock tokens" },
      { name: "Hyperliquid", does: "Perpetuals with capped margin" },
      { name: "Polymarket", does: "Prediction market bets, capped per bet" }
    ]
  },
  {
    id: "import",
    title: "Agent Import (Portability)",
    does: "Bring an agent you built elsewhere, then give it live rails.",
    items: [
      { name: "OpenClaw", does: "Import its skills, tools and memory" },
      { name: "Claude Code", does: "Import its instructions and MCP servers" },
      { name: "Codex CLI", does: "Import its instructions and MCP servers" },
      { name: "Cursor", does: "Import its rules and MCP servers" },
      { name: "Windsurf", does: "Import its rules and MCP servers" },
      { name: "Cline", does: "Import its rules and MCP servers" }
    ]
  }
];

/** How many distinct apps and markets the stack and the services agents call add up to (counted, not rounded up). */
export const STACK_NAMES = [...new Set(STACK.flatMap((g) => g.items.filter((i) => !i.soon).map((i) => i.name)))];

// ---- Attributing a step -----------------------------------------------------------------------------------------

export type StepKind = "check" | "memory" | "payment" | "trade" | "research" | "launch" | "earn" | "blocked";

const KIND_OF: Record<string, StepKind> = {
  stoa: "check",
  oddsengine: "check",
  upoch: "check",
  rushr: "check",
  venin: "check",
  memoria: "memory",
  brainchain: "memory",
  priors: "research",
  "tokyo futuro": "payment",
  toll: "payment",
  idlex: "payment",
  "zero lux": "payment",
  tensorgrid: "payment",
  coinbase: "trade",
  binance: "trade",
  "interactive brokers": "trade",
  public: "trade",
  liquid: "trade",
  robinhood: "trade",
  hyperliquid: "trade",
  polymarket: "trade",
  longbow: "trade"
};
const ORDER_TOOL = /(^|_)(buy|sell|order|spread|event|trade|swap|bet|open|close)(_|$)/;

/** What kind of step a recorded tool call was, for the feed and the totals. */
export function stepKind(service: string, tool: string, blocked?: string): StepKind {
  if (blocked) return "blocked";
  const s = service.toLowerCase().replace(/\s*\(.*\)$/, "");
  const k = KIND_OF[s];
  if (s === "pons") return /claim/.test(tool) ? "earn" : /propose|launch/.test(tool) ? "launch" : "research";
  if (k === "trade") return ORDER_TOOL.test(tool.toLowerCase()) ? "trade" : "research";
  if (k === "check" && s === "stoa" && /buy_service/.test(tool)) return "payment";
  return k ?? "research";
}

/** The word a feed uses for a step that went through, by kind ("Stoa passed", "Memoria saved"). */
export function stepVerb(kind: StepKind, ok: boolean): string {
  if (!ok) return "did not answer";
  return { check: "checked", memory: "saved", payment: "paid", trade: "traded", research: "read", launch: "launch proposed", earn: "fees claimed", blocked: "blocked" }[kind];
}

// ---- Feed and scoreboard -----------------------------------------------------------------------------------------

export type LiveStep = { service: string; tool: string; ok: boolean; kind: StepKind; blocked?: string };
export type LiveRun = { id: string; agentId: string; agent: string; house: boolean; at: number; steps: LiveStep[]; lines: string[]; txs: string[]; trades: number };
export type LiveAgent = {
  id: string;
  name: string;
  kind: string;
  house: boolean;
  account: string;
  runs: number;
  actions: number;
  trades: number;
  blocked: number;
  /** Closed trades it has a cost for: share that sold for more than they cost, and realized profit in USD. */
  closedTrades: number;
  winRate: number | null;
  pnlUsd: number | null;
  services: string[];
  lastAt: number | null;
  cloneable: boolean;
  /** Its Nomad Score (null until it has enough history) and band. */
  score?: number | null;
  band?: string;
};
export type LiveTotals = {
  since: number | null;
  activeAgents: number;
  runs: number;
  actions: number;
  trades: number;
  blocked: number;
  byService: { service: string; kind: StepKind; count: number }[];
  checks: number;
  memories: number;
  payments: number;
  /** Tokens agents launched on Pons (each approved by its creator), and the USDG creator fees agents claimed. */
  ponsLaunches?: number;
  ponsFeesUsd?: number;
  nomad: { spentOnAgents: number | null; burned: number | null };
};
export type LiveSnapshot = { agents: LiveAgent[]; runs: LiveRun[]; totals: LiveTotals; nomadAi: { moves: string[]; services: string[] } | null; at: number };

// ---- Opting in ---------------------------------------------------------------------------------------------------

export const SHOW_ON_LIVE_ACTION = "show it on nomad live and let others clone its setup";
export const HIDE_FROM_LIVE_ACTION = "hide it from nomad live";

// ---- The limit check ---------------------------------------------------------------------------------------------

export type CheckPolicy = {
  /** The most one action may move, in USD. */
  maxPerActionUsd: number;
  /** How many actions a day, and how many are used already. */
  actionsPerDay?: number;
  usedToday?: number;
  /** Venues or services the agent may use; absent means any. */
  allowedVenues?: string[];
  /** The most a swap may move the price, in percent (Nomad's own agents use 2). */
  maxPriceImpactPct?: number;
  /** Addresses money may be sent to; absent or empty means no transfers. */
  allowedRecipients?: string[];
  /** Whether selling what it doesn't hold, borrowing or leverage are allowed (Nomad's own agents: never). */
  allowShort?: boolean;
  allowLeverage?: boolean;
};
export type CheckAction = {
  kind: "trade" | "payment" | "transfer" | "bet" | "approval" | "other";
  usd: number;
  venue?: string;
  side?: "buy" | "sell" | "short";
  priceImpactPct?: number;
  leverage?: number;
  recipient?: string;
};
export type CheckResult = { allowed: boolean; reasons: string[]; checked: string[] };

/** Nomad's guardrails as a pure check: whether an action fits a policy, and why not. Signs and sends nothing. */
export function checkAction(policy: CheckPolicy, action: CheckAction): CheckResult {
  const reasons: string[] = [];
  const checked: string[] = [];
  const usd = Number(action.usd);
  const cap = Number(policy.maxPerActionUsd);
  checked.push("per-action limit");
  if (!Number.isFinite(usd) || usd < 0) reasons.push("The action's USD amount is missing or not a number.");
  else if (!Number.isFinite(cap) || cap < 0) reasons.push("The policy's maxPerActionUsd is missing or not a number.");
  else if (usd > cap) reasons.push(`It moves $${usd.toFixed(2)}, over the $${cap.toFixed(2)} allowed per action.`);
  if (policy.actionsPerDay !== undefined) {
    checked.push("daily limit");
    if ((policy.usedToday ?? 0) >= policy.actionsPerDay) reasons.push(`Today's ${policy.actionsPerDay} actions are used up.`);
  }
  if (policy.allowedVenues?.length) {
    checked.push("allowed venues");
    const v = (action.venue ?? "").toLowerCase();
    if (!policy.allowedVenues.some((x) => x.toLowerCase() === v)) reasons.push(`${action.venue ?? "This venue"} isn't one of the allowed venues.`);
  }
  if (action.kind === "trade" || action.kind === "bet") {
    if (action.priceImpactPct !== undefined) {
      checked.push("price impact");
      const max = policy.maxPriceImpactPct ?? 2;
      if (!(Number(action.priceImpactPct) <= max)) reasons.push(`It would move the price ${Number(action.priceImpactPct).toFixed(1)}%, more than ${max}%.`);
    }
    checked.push("no shorting");
    if (action.side === "short" && !policy.allowShort) reasons.push("Selling what it doesn't hold isn't allowed.");
    checked.push("no leverage");
    if ((action.leverage ?? 1) > 1 && !policy.allowLeverage) reasons.push("Leverage isn't allowed.");
  }
  if (action.kind === "transfer" || action.kind === "payment") {
    checked.push("allowed recipients");
    const to = (action.recipient ?? "").toLowerCase();
    if (action.kind === "transfer" && !(policy.allowedRecipients ?? []).some((r) => r.toLowerCase() === to)) reasons.push("Transfers go only to allowed recipients, and this one isn't listed.");
    if (action.kind === "payment" && policy.allowedRecipients?.length && !policy.allowedRecipients.some((r) => r.toLowerCase() === to)) reasons.push("This payment's recipient isn't listed.");
  }
  if (action.kind === "approval") {
    checked.push("no open approvals");
    reasons.push("Token approvals of its own aren't allowed: an approval can outlive the action.");
  }
  return { allowed: reasons.length === 0, reasons, checked };
}

/** Reads a policy and an action from untrusted JSON, or says what is wrong. */
export function parseCheck(b: unknown): { policy: CheckPolicy; action: CheckAction } | { error: string } {
  const o = (b && typeof b === "object" ? b : {}) as Record<string, unknown>;
  const p = (o.policy && typeof o.policy === "object" ? o.policy : null) as Record<string, unknown> | null;
  const a = (o.action && typeof o.action === "object" ? o.action : null) as Record<string, unknown> | null;
  if (!p || !a) return { error: "Send {policy, action}. See /docs/agents#live-api." };
  const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string").slice(0, 50).map((x) => x.slice(0, 80)) : undefined);
  const n = (v: unknown) => (v === undefined || v === null || v === "" ? undefined : Number(v));
  const kinds = ["trade", "payment", "transfer", "bet", "approval", "other"] as const;
  const kind = kinds.find((k) => k === a.kind);
  if (!kind) return { error: `action.kind must be one of ${kinds.join(", ")}.` };
  const policy: CheckPolicy = {
    maxPerActionUsd: Number(p.maxPerActionUsd),
    actionsPerDay: n(p.actionsPerDay),
    usedToday: n(p.usedToday),
    allowedVenues: list(p.allowedVenues),
    maxPriceImpactPct: n(p.maxPriceImpactPct),
    allowedRecipients: list(p.allowedRecipients),
    allowShort: p.allowShort === true,
    allowLeverage: p.allowLeverage === true
  };
  const side = a.side === "buy" || a.side === "sell" || a.side === "short" ? a.side : undefined;
  const action: CheckAction = { kind, usd: Number(a.usd), venue: typeof a.venue === "string" ? a.venue.slice(0, 80) : undefined, side, priceImpactPct: n(a.priceImpactPct), leverage: n(a.leverage), recipient: typeof a.recipient === "string" ? a.recipient.slice(0, 80) : undefined };
  return { policy, action };
}
