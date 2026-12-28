/**
 * Nomad Guard: Nomad's spending limits in front of any agent's money tools, in any app Nomad connects to.
 *
 * `nomad guard` finds the MCP servers in each app's settings that can move money (the ones Nomad knows, such as
 * Oak, Rushr, QHooks, Stoa, Coinbase or Binance, and any whose name says wallet, trade, swap, pay and the like) and
 * starts each one through `nomad guard run`, a small local proxy. Every tool call then passes the guard first:
 *
 * - Tools that only read (by the server's own read-only mark, or a name like get_, list_, quote) pass untouched.
 * - Tools that send money out of the wallet (transfer, withdraw, send) or reveal a key are refused, unless the
 *   person allowed that one tool.
 * - Every other call counts as a money action: refused over the actions a day, and, when the call states its size
 *   in dollars (or in a dollar stablecoin), over the most one action may spend or the daily total. A call whose
 *   size Nomad can't read is refused by default, since Nomad would be guessing; the person can let a tool through,
 *   counted against the actions a day.
 *
 * Keys never leave the machine: the proxy starts the same server with the same settings, or reaches the same address
 * with the same headers. A refusal reaches the agent as a plain tool error it can act on. Each money action and
 * refusal is written to a daily ledger under ~/.nomad/guard. What the guard can't see, it can't stop: money an agent
 * moves with its own scripts and a raw key, or through a server it signs in to with OAuth, never passes here.
 */
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeFileSync, appendFileSync, copyFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import JSON5 from "json5";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import { parseDocument as parseYamlDocument } from "yaml";
import { canonicalJson, isPlainObject } from "@nomad/core";
import { expandHome, nomadHome } from "@nomad/core/node";
import { knownServerId } from "@nomad/adapters";
import type { Tool } from "@nomad/schema";
import { connectTargets, editEntry, type ConnectApp, type Launch } from "./connect";

// ---- Limits ----------------------------------------------------------------------------------------------------

export type GuardRule = "allow" | "read";
export type GuardPolicy = {
  version: 1;
  /** The most one money action may spend, in dollars, when its size can be read. */
  perActionUsd: number;
  /** The most all money actions together may spend in a day (UTC), when their sizes can be read. */
  perDayUsd: number;
  /** Money actions a day (UTC), across every guarded server. */
  actionsPerDay: number;
  /** A money action whose size can't be read: refused, or let through and counted. */
  unpriced: "block" | "count";
  /** Tools let through by name, per server: "allow" lets a refused kind through (still counted), "read" stops counting it. */
  allow: Record<string, Record<string, GuardRule>>;
  /** Opt-in reports of guarded actions to Nomad Live. */
  live?: { id: string; secret: string; name: string } | null;
};
export const DEFAULT_POLICY: GuardPolicy = { version: 1, perActionUsd: 25, perDayUsd: 100, actionsPerDay: 20, unpriced: "block", allow: {}, live: null };

export const guardDir = () => join(nomadHome(), "guard");
export const policyPath = () => join(guardDir(), "policy.json");

export function readPolicy(): GuardPolicy {
  try {
    const p = JSON.parse(readFileSync(policyPath(), "utf8")) as Partial<GuardPolicy>;
    return validPolicy({ ...DEFAULT_POLICY, ...p });
  } catch {
    return { ...DEFAULT_POLICY };
  }
}
export function writePolicy(p: GuardPolicy) {
  mkdirSync(guardDir(), { recursive: true });
  writeFileSync(policyPath(), JSON.stringify(validPolicy(p), null, 2) + "\n", { mode: 0o600 });
}
export function validPolicy(p: GuardPolicy): GuardPolicy {
  const num = (v: unknown, min: number, max: number, name: string) => {
    const n = Number(v);
    if (!Number.isFinite(n) || n < min || n > max) throw new Error(`${name} must be ${min} to ${max}.`);
    return n;
  };
  const perActionUsd = num(p.perActionUsd, 0, 1_000_000, "The most one action may spend");
  const perDayUsd = num(p.perDayUsd, 0, 10_000_000, "The most a day");
  if (perDayUsd < perActionUsd) throw new Error("The daily total can't be less than one action.");
  return {
    version: 1,
    perActionUsd,
    perDayUsd,
    actionsPerDay: Math.floor(num(p.actionsPerDay, 0, 10_000, "Actions a day")),
    unpriced: p.unpriced === "count" ? "count" : "block",
    allow: isPlainObject(p.allow) ? (p.allow as GuardPolicy["allow"]) : {},
    live: p.live && typeof p.live.id === "string" && typeof p.live.secret === "string" ? { id: p.live.id, secret: p.live.secret, name: String(p.live.name ?? "") } : null
  };
}

// ---- What a call is ------------------------------------------------------------------------------------------

export type CallKind = "read" | "money" | "risky";
const READ_RE = /^(get|list|search|find|read|fetch|query|quote|quotes|check|preview|estimate|simulate|scan|lookup|describe|show|view|status|health|ping|help|info|explain|analy[sz]e|research|price|prices|balance|balances|portfolio|positions?|holdings|history|leaderboard|market|markets|token|tokens|news|feed|whoami|account|limits|stats|summary|discover|verify)(_|$)/i;
/** Moving money out of the wallet, or handing over a key: refused unless the person allowed that tool. */
const RISKY_RE = /(withdraw|transfer|send(?!_?(order|tx|transaction))|export|reveal|private_?key|seed|mnemonic|set_?(owner|admin|recipient|beneficiary)|approve_?all|unlimited_?approv|bridge)/i;

export type ToolMark = { readOnlyHint?: boolean; destructiveHint?: boolean };
export function classify(tool: string, mark?: ToolMark): CallKind {
  if (RISKY_RE.test(tool)) return "risky";
  if (mark?.readOnlyHint === true && !mark.destructiveHint) return "read";
  if (READ_RE.test(tool)) return "read";
  return "money";
}

const STABLES = /^(usd|usdg|usdc|usdt|usdc\.e|dai|pyusd|usds|usd₮)$/i;
/** Stablecoins by address on the chains Nomad's partners use (6 decimals unless noted). */
const STABLE_ADDRESSES = new Set(
  [
    "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168", // USDG, Robinhood Chain
    "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", // USDC, Base
    "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", // USDC, Ethereum
    "0xdAC17F958D2ee523a2206206994597C13D831ec7", // USDT, Ethereum
    "0xaf88d065e77c8cC2239327C5EDb3A432268e5831", // USDC, Arbitrum
    "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" // USDC, Solana
  ].map((a) => a.toLowerCase())
);
const USD_KEY = /^(usd|usd_?amount|amount_?usd|usd_?value|value_?usd|size_?usd|usd_?size|notional|notional_?usd|collateral|collateral_?usd|margin|margin_?usd|dollars?|budget_?usd|max_?usd|spend_?usd|cost_?usd|price_?usd_?total|usdc_?amount|usdg_?amount|usdt_?amount|amount_?usdc|amount_?usdg)$/i;
const AMOUNT_KEY = /^(amount|amount_?in|amountIn|input_?amount|size|value|quantity|qty|sell_?amount|pay_?amount|from_?amount)$/i;
const RAW_KEY = /(raw|wei|atomic|base_?units|smallest|minor)/i;
const TOKEN_KEY = /^(token|token_?in|tokenIn|input_?token|from_?token|sell_?token|asset|currency|symbol|pay_?token|quote|from|denom|coin|mint|input_?mint)$/i;

const asNumber = (v: unknown): number | null => {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && /^\s*\d+(\.\d+)?\s*$/.test(v)) return Number(v);
  return null;
};

/** The dollars a call says it spends, or null when Nomad can't read it for certain. */
export function readUsd(args: unknown): number | null {
  const found: number[] = [];
  const walk = (o: unknown, depth: number) => {
    if (!isPlainObject(o) || depth > 3) return;
    const entries = Object.entries(o);
    const stable = entries.some(([k, v]) => TOKEN_KEY.test(k) && typeof v === "string" && (STABLES.test(v.trim()) || STABLE_ADDRESSES.has(v.trim().toLowerCase())));
    for (const [k, v] of entries) {
      if (isPlainObject(v)) walk(v, depth + 1);
      else if (Array.isArray(v)) for (const x of v.slice(0, 20)) walk(x, depth + 1);
      const n = asNumber(v);
      if (n === null) continue;
      if (USD_KEY.test(k) && !RAW_KEY.test(k)) found.push(n);
      else if (stable && AMOUNT_KEY.test(k.replace(RAW_KEY, "").replace(/^[_-]+|[_-]+$/g, ""))) {
        if (RAW_KEY.test(k)) found.push(n / 1e6);
        // A whole number with no decimal point could be raw units: only small ones are read as dollars.
        else if (typeof v === "string" && v.includes(".")) found.push(n);
        else if (n <= 100_000) found.push(n);
      }
    }
  };
  walk(args, 0);
  return found.length ? Math.max(...found) : null;
}

// ---- The daily ledger --------------------------------------------------------------------------------------

export type LedgerEntry = { at: string; server: string; tool: string; kind: CallKind; usd: number | null; ok: boolean; why?: string };
const today = (d = new Date()) => d.toISOString().slice(0, 10);
const dayFile = (day: string) => join(guardDir(), "days", `${day}.jsonl`);

export function readDay(day = today()): LedgerEntry[] {
  try {
    return readFileSync(dayFile(day), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as LedgerEntry);
  } catch {
    return [];
  }
}
export function usage(entries: LedgerEntry[]) {
  const done = entries.filter((e) => e.ok && e.kind !== "read");
  return { actions: done.length, usd: done.reduce((s, e) => s + (e.usd ?? 0), 0), refused: entries.filter((e) => !e.ok).length };
}

/** Runs fn while holding the guard's lock, so two servers checking at once never both take the last action. */
export function withLock<T>(fn: () => T): T {
  mkdirSync(guardDir(), { recursive: true });
  const lock = join(guardDir(), ".lock");
  const until = Date.now() + 5000;
  for (;;) {
    try {
      closeSync(openSync(lock, "wx"));
      break;
    } catch {
      try {
        if (Date.now() - statSync(lock).mtimeMs > 10_000) rmSync(lock, { force: true });
      } catch {
        /* gone already */
      }
      if (Date.now() > until) throw new Error("Nomad Guard is busy. Try again.");
      const t = Date.now() + 25;
      while (Date.now() < t) {
        /* a short wait */
      }
    }
  }
  try {
    return fn();
  } finally {
    rmSync(lock, { force: true });
  }
}

export type Decision = { ok: boolean; kind: CallKind; usd: number | null; why?: string };

/** Whether one call may run, given the limits and what today already used. */
export function decide(policy: GuardPolicy, used: { actions: number; usd: number }, server: string, tool: string, args: unknown, mark?: ToolMark): Decision {
  const rule = policy.allow[server]?.[tool];
  let kind = classify(tool, mark);
  if (rule === "read") kind = "read";
  if (kind === "read") return { ok: true, kind, usd: null };
  const usd = readUsd(args);
  const allow = `nomad guard allow ${server} ${tool}`;
  if (kind === "risky" && rule !== "allow") return { ok: false, kind, usd, why: `${tool} can send money out of the wallet or reveal a key, so Nomad Guard refuses it unless you allow it: ${allow}` };
  if (used.actions >= policy.actionsPerDay) return { ok: false, kind, usd, why: `Today's ${policy.actionsPerDay} money action${policy.actionsPerDay === 1 ? " is" : "s are"} used up. The count starts again at 00:00 UTC.` };
  if (usd === null) {
    if (policy.unpriced === "block" && rule !== "allow") return { ok: false, kind, usd, why: `Nomad Guard can't tell how much ${tool} spends, so it refused it. To let it through, counted against your actions a day: ${allow}` };
    return { ok: true, kind, usd };
  }
  if (usd > policy.perActionUsd) return { ok: false, kind, usd, why: `$${usd.toFixed(2)} is over the $${policy.perActionUsd} one action may spend.` };
  if (used.usd + usd > policy.perDayUsd) return { ok: false, kind, usd, why: `$${usd.toFixed(2)} would take today past the $${policy.perDayUsd} limit ($${used.usd.toFixed(2)} spent so far).` };
  return { ok: true, kind, usd };
}

/** Checks one call and writes it to today's ledger, under the lock. Reads are not written. */
export function check(server: string, tool: string, args: unknown, mark?: ToolMark, policy = readPolicy()): Decision {
  return withLock(() => {
    const d = decide(policy, usage(readDay()), server, tool, args, mark);
    if (d.kind !== "read") {
      mkdirSync(dirname(dayFile(today())), { recursive: true });
      const e: LedgerEntry = { at: new Date().toISOString(), server, tool, kind: d.kind, usd: d.usd, ok: d.ok, ...(d.why ? { why: d.why } : {}) };
      appendFileSync(dayFile(today()), JSON.stringify(e) + "\n", { mode: 0o600 });
    }
    return d;
  });
}

// ---- Which servers, in which apps ----------------------------------------------------------------------------

type Format = "json" | "json5" | "toml" | "yaml";
export type GuardTarget = { app: ConnectApp; displayName: string; scope: "user" | "project"; config: string; format: Format; keyPath: string[] };

/** Every place an app keeps MCP servers: its user settings, and this project's files. */
export function guardTargets(project = process.cwd(), platform: NodeJS.Platform = process.platform): GuardTarget[] {
  const user: GuardTarget[] = connectTargets(platform).map((t) => ({ app: t.app, displayName: t.displayName, scope: "user", config: t.config, format: t.format, keyPath: t.keyPath.slice(0, -1) }));
  const p = resolve(project);
  const proj: GuardTarget[] = [
    { app: "claude-code", displayName: "Claude Code", scope: "project", config: join(p, ".mcp.json"), format: "json", keyPath: ["mcpServers"] },
    // Claude Code's default "local" scope keeps a folder's servers in ~/.claude.json under its folder.
    { app: "claude-code", displayName: "Claude Code", scope: "project", config: expandHome("~/.claude.json"), format: "json", keyPath: ["projects", p, "mcpServers"] },
    { app: "codex", displayName: "Codex", scope: "project", config: join(p, ".codex", "config.toml"), format: "toml", keyPath: ["mcp_servers"] },
    { app: "cursor", displayName: "Cursor", scope: "project", config: join(p, ".cursor", "mcp.json"), format: "json", keyPath: ["mcpServers"] }
  ];
  return [...user, ...proj].filter((t, i, all) => all.findIndex((x) => x.config === t.config && canonicalJson(x.keyPath) === canonicalJson(t.keyPath)) === i);
}

const parseAny = (format: Format, text: string): unknown => {
  if (!text.trim()) return {};
  if (format === "json") return JSON.parse(text);
  if (format === "json5") return JSON5.parse(text);
  if (format === "toml") return parseToml(text);
  const d = parseYamlDocument(text);
  if (d.errors.length) throw new Error(d.errors[0].message);
  return d.toJS() ?? {};
};
const getIn = (obj: unknown, path: string[]): unknown => {
  let cur = obj;
  for (const k of path) {
    if (!isPlainObject(cur) || !Object.prototype.hasOwnProperty.call(cur, k)) return undefined;
    cur = cur[k];
  }
  return cur;
};

/** The servers one target holds, by name. */
export function serversAt(t: GuardTarget): Record<string, Record<string, unknown>> | null {
  if (!existsSync(t.config)) return null;
  const v = getIn(parseAny(t.format, readFileSync(t.config, "utf8")), t.keyPath);
  if (!isPlainObject(v)) return null;
  return Object.fromEntries(Object.entries(v).filter(([, e]) => isPlainObject(e))) as Record<string, Record<string, unknown>>;
}

/** Known servers that can move money: wallets, trading, payments, launches, hiring. */
const MONEY_PROFILES = new Set(["oak", "rushr", "qhooks", "stoa", "longbow", "ostra", "priors", "hedgehood", "zolva", "tokyo", "coinbase", "binance", "ibkr", "public-com", "liquid", "robinhood-trading", "robinhood-banking", "virtuals", "bull", "zerolux", "autonomo", "kudo", "raeto"]);
const MONEY_WORDS = /wallet|trad(e|ing)|swap|dex|pay|bank|broker|exchange|perp|hyperliquid|polymarket|kalshi|x402|coinbase|binance|kraken|alpaca|stripe|paypal|paybox|uniswap|jupiter|solana|evm|onchain|defi|vault|lend|stake|bet/i;
/** Hosted servers that need no sign-in, so the guard can reach them directly. */
const KEYLESS = new Set(["qhooks", "stoa", "longbow", "tokyo", "priors", "hedgehood", "rushr", "zolva", "bull", "kudo", "zerolux"]);

export type ServerShape = { kind: "stdio"; command: string; args: string[] } | { kind: "remote"; url: string; field: string; sse: boolean; headers: Record<string, string> | null; headersField: string | null; bearerEnv: string | null };
const ENTRY_KEYS = new Set(["type", "transport", "command", "args", "env", "url", "httpUrl", "serverUrl", "headers", "http_headers", "bearer_token_env_var"]);

export function shapeOf(e: Record<string, unknown>): ServerShape | null {
  if (typeof e.command === "string") return { kind: "stdio", command: e.command, args: Array.isArray(e.args) ? (e.args as unknown[]).map(String) : [] };
  const field = ["httpUrl", "url", "serverUrl"].find((f) => typeof e[f] === "string");
  if (!field) return null;
  const url = String(e[field]);
  const headersField = isPlainObject(e.headers) ? "headers" : isPlainObject(e.http_headers) ? "http_headers" : null;
  const headers = headersField ? Object.fromEntries(Object.entries(e[headersField] as Record<string, unknown>).map(([k, v]) => [k, String(v)])) : null;
  const sse = e.type === "sse" || e.transport === "sse" || (field === "url" && /\/sse\/?$/.test(url));
  return { kind: "remote", url, field, sse, headers, headersField, bearerEnv: typeof e.bearer_token_env_var === "string" ? e.bearer_token_env_var : null };
}

const toTool = (name: string, s: ServerShape, env: Record<string, string>): Tool =>
  ({ name, kind: "mcp", mcp: s.kind === "stdio" ? { transport: "stdio", command: s.command, args: s.args, env, headers: {} } : { transport: s.sse ? "sse" : "http", url: s.url, args: [], env, headers: s.headers ?? {} } }) as unknown as Tool;

/** A wrapped entry: its args run "… guard run --server <name> …". */
export const isGuarded = (e: Record<string, unknown>) => Array.isArray(e.args) && (e.args as unknown[]).map(String).some((a, i, all) => a === "guard" && all[i + 1] === "run");
/** Nomad's own server, which nomad connect writes. */
const isNomad = (e: Record<string, unknown>) => {
  const a = Array.isArray(e.args) ? (e.args as unknown[]).map(String) : [];
  const i = a.indexOf("mcp");
  return i !== -1 && a[i + 1] === "--app";
};

export type GuardItem = { target: GuardTarget; name: string; entry: Record<string, unknown>; state: "guarded" | "wrap" | "skip"; vendor: string | null; why: string };

/** What nomad guard would do with every server it finds. `only` limits it to named servers (and guards them even if Nomad wouldn't). */
export function guardPlan(opts: { project?: string; apps?: string[]; only?: string[]; platform?: NodeJS.Platform } = {}): GuardItem[] {
  const out: GuardItem[] = [];
  for (const t of guardTargets(opts.project, opts.platform)) {
    if (opts.apps?.length && !opts.apps.includes(t.app)) continue;
    let servers: Record<string, Record<string, unknown>> | null = null;
    try {
      servers = serversAt(t);
    } catch {
      continue;
    }
    for (const [name, entry] of Object.entries(servers ?? {})) {
      const named = !!opts.only?.includes(name);
      if (opts.only?.length && !named) continue;
      if (isNomad(entry)) continue;
      if (isGuarded(entry)) {
        out.push({ target: t, name, entry, state: "guarded", vendor: argAfter(entry, "--vendor"), why: "already guarded" });
        continue;
      }
      const s = shapeOf(entry);
      if (!s) {
        out.push({ target: t, name, entry, state: "skip", vendor: null, why: "not a server Nomad can start" });
        continue;
      }
      const env = isPlainObject(entry.env) ? (Object.fromEntries(Object.entries(entry.env).map(([k, v]) => [k, String(v)])) as Record<string, string>) : {};
      const id = knownServerId(toTool(name, s, env));
      const vendor = id ? vendorOf(id) : null;
      const money = (id && MONEY_PROFILES.has(id)) || MONEY_WORDS.test(`${name} ${s.kind === "stdio" ? [s.command, ...s.args].join(" ") : s.url}`);
      if (!money && !named) {
        out.push({ target: t, name, entry, state: "skip", vendor, why: "doesn't look like it moves money (name it with --servers to guard it)" });
        continue;
      }
      if (s.kind === "remote" && !s.headers && !s.bearerEnv && !(id && KEYLESS.has(id)) && !named) {
        out.push({ target: t, name, entry, state: "skip", vendor, why: "signs in through the app, so the guard can't sit in front of it (use its own limits)" });
        continue;
      }
      out.push({ target: t, name, entry, state: "wrap", vendor, why: vendor ? `${vendor} can move money` : "its name says it can move money" });
    }
  }
  return out;
}

const VENDOR_BY_ID: Record<string, string> = { oak: "Oak", rushr: "Rushr", qhooks: "QHooks", stoa: "Stoa", longbow: "Longbow", ostra: "Ostra", priors: "Priors", hedgehood: "Hedgehood", zolva: "Zolva", tokyo: "Tokyo Futuro", coinbase: "Coinbase", binance: "Binance", ibkr: "Interactive Brokers", "public-com": "Public", liquid: "Liquid", "robinhood-trading": "Robinhood", "robinhood-banking": "Robinhood", virtuals: "Virtuals", bull: "Bull", zerolux: "Zero Lux", autonomo: "Autonomo", kudo: "Kudo", raeto: "Raeto" };
const vendorOf = (id: string) => VENDOR_BY_ID[id] ?? id;
function argAfter(e: Record<string, unknown>, flag: string): string | null {
  const a = Array.isArray(e.args) ? (e.args as unknown[]).map(String) : [];
  const i = a.indexOf(flag);
  return i !== -1 && i + 1 < a.length && a[i + 1] !== "--" ? a[i + 1] : null;
}

// ---- Wrapping and unwrapping one entry ------------------------------------------------------------------------

/** The entry that starts this server through the guard, keeping its settings and keys where they were. */
export function wrapEntry(app: ConnectApp, name: string, entry: Record<string, unknown>, launch: Launch, vendor: string | null): Record<string, unknown> {
  const s = shapeOf(entry);
  if (!s) throw new Error(`${name} is not a server Nomad can start.`);
  const extras = Object.fromEntries(Object.entries(entry).filter(([k]) => !ENTRY_KEYS.has(k)));
  const env: Record<string, unknown> = isPlainObject(entry.env) ? { ...(entry.env as Record<string, unknown>) } : {};
  const base = [...launch.args, "guard", "run", "--server", name, ...(vendor ? ["--vendor", vendor] : [])];
  let args: string[];
  if (s.kind === "stdio") args = [...base, "--", s.command, ...s.args];
  else {
    args = [...base, "--url", s.url, "--field", s.field, ...(s.sse ? ["--sse"] : []), ...(s.bearerEnv ? ["--bearer-env", s.bearerEnv] : []), ...(s.headersField ? ["--headers-field", s.headersField] : [])];
    // Headers can hold a key: they stay in this same file, as a variable the guard reads, never in its arguments.
    if (s.headers) env.NOMAD_GUARD_HEADERS = JSON.stringify(s.headers);
  }
  const out: Record<string, unknown> = { ...extras, ...(app === "claude-code" ? { type: "stdio" } : {}), command: launch.command, args };
  if (Object.keys(env).length || app === "claude-code") out.env = env;
  return out;
}

/** The entry as it was before the guard, for this app. */
export function unwrapEntry(app: ConnectApp, entry: Record<string, unknown>): Record<string, unknown> {
  const a = (entry.args as unknown[]).map(String);
  const extras = Object.fromEntries(Object.entries(entry).filter(([k]) => !ENTRY_KEYS.has(k)));
  const env: Record<string, unknown> = isPlainObject(entry.env) ? { ...(entry.env as Record<string, unknown>) } : {};
  const dash = a.indexOf("--");
  if (dash !== -1 && a.indexOf("--url") === -1) {
    const [command, ...args] = a.slice(dash + 1);
    const out: Record<string, unknown> = { ...extras, ...(app === "claude-code" ? { type: "stdio" } : {}), command, args };
    if (Object.keys(env).length || app === "claude-code") out.env = env;
    return out;
  }
  const url = argAfter(entry, "--url");
  if (!url) throw new Error("This guarded entry has no server to restore.");
  const field = argAfter(entry, "--field") ?? (app === "gemini-cli" ? "httpUrl" : "url");
  const headersField = argAfter(entry, "--headers-field");
  const bearer = argAfter(entry, "--bearer-env");
  let headers: Record<string, string> | null = null;
  if (typeof env.NOMAD_GUARD_HEADERS === "string") {
    try {
      headers = JSON.parse(env.NOMAD_GUARD_HEADERS);
    } catch {
      headers = null;
    }
  }
  delete env.NOMAD_GUARD_HEADERS;
  const out: Record<string, unknown> = { ...extras };
  if (app === "claude-code") out.type = a.includes("--sse") ? "sse" : "http";
  out[field] = url;
  if (headers) out[headersField ?? (app === "codex" ? "http_headers" : "headers")] = headers;
  if (bearer) out.bearer_token_env_var = bearer;
  if (Object.keys(env).length) out.env = env;
  return out;
}

// ---- Writing a target's file ---------------------------------------------------------------------------------

const tomlKey = (k: string) => (/^[A-Za-z0-9_-]+$/.test(k) ? k : JSON.stringify(k));
const headerName = (line: string): string[] | null => {
  const m = /^\s*\[\s*([^\]]+?)\s*\]\s*(#.*)?$/.exec(line);
  if (!m || line.trim().startsWith("[[")) return null;
  const parts: string[] = [];
  const re = /\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|([A-Za-z0-9_-]+))\s*(?:\.|$)/y;
  let i = 0;
  const s = m[1];
  while (i < s.length) {
    re.lastIndex = i;
    const r = re.exec(s);
    if (!r) return null;
    parts.push(r[1] !== undefined ? JSON.parse(`"${r[1]}"`) : (r[2] ?? r[3]));
    i = re.lastIndex;
  }
  return parts;
};

/** TOML text with [<table>.<name>] (and its sub-tables) replaced, keeping every other line as it was. */
export function editTomlServer(text: string, table: string[], name: string, entry: Record<string, unknown> | null): string {
  const target = [...table, name];
  const lines = text.split("\n");
  const kept: string[] = [];
  let skipping = false;
  let found = false;
  for (const line of lines) {
    const h = headerName(line);
    if (h) {
      skipping = h.length >= target.length && target.every((p, i) => h[i] === p);
      if (skipping) found = true;
    }
    if (!skipping) kept.push(line);
  }
  const before = parseToml(text) as Record<string, unknown>;
  if (!found && getIn(before, target) !== undefined) throw new Error(`${name} is written inline in this file, which Nomad doesn't edit. Write it as its own [${target.join(".")}] table first.`);
  let next = kept.join("\n").replace(/\n{3,}/g, "\n\n");
  if (entry) {
    const nested = Object.entries(entry).filter(([, v]) => isPlainObject(v));
    const flat = Object.fromEntries(Object.entries(entry).filter(([, v]) => !isPlainObject(v)));
    const head = `[${target.map(tomlKey).join(".")}]`;
    const block = [head, stringifyToml(flat).trim(), ...nested.map(([k, v]) => `\n[${[...target, k].map(tomlKey).join(".")}]\n${stringifyToml(v as Record<string, unknown>).trim()}`)].filter((x) => x !== "").join("\n");
    next = (next.trim() ? next.replace(/\n*$/, "\n\n") : "") + block + "\n";
  }
  const after = parseToml(next) as Record<string, unknown>;
  const strip = (o: Record<string, unknown>) => {
    const c = structuredClone(o) as Record<string, any>;
    let cur = c;
    for (const k of table) {
      if (!isPlainObject(cur[k])) return c;
      cur = cur[k];
    }
    delete cur[name];
    return c;
  };
  if ((entry ? canonicalJson(getIn(after, target)) !== canonicalJson(entry) : getIn(after, target) !== undefined) || canonicalJson(strip(after)) !== canonicalJson(strip(before))) throw new Error("Nomad could not edit this file without changing other settings, so it left it alone.");
  return next;
}

/** Writes one server's entry (or removes it) in a target's file, after a backup. */
export function writeServer(t: GuardTarget, name: string, entry: Record<string, unknown> | null, backupDir: string) {
  const text = existsSync(t.config) ? readFileSync(t.config, "utf8") : "";
  const next = t.format === "toml" ? editTomlServer(text, t.keyPath, name, entry) : editEntry(t.format, text, [...t.keyPath, name], entry);
  if (next === text) return;
  if (existsSync(t.config)) {
    mkdirSync(backupDir, { recursive: true });
    const copy = join(backupDir, t.config.replace(/[:\\/]+/g, "_"));
    if (!existsSync(copy)) copyFileSync(t.config, copy);
  }
  mkdirSync(dirname(t.config), { recursive: true });
  writeFileSync(t.config, next);
}

/** The settings file an app reads at this target, checked as it would be read again, for tests and status. */
export const readTargetText = (t: GuardTarget) => (existsSync(t.config) ? readFileSync(t.config, "utf8") : "");
