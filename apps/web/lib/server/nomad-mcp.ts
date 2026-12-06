/**
 * Nomad's MCP tools, for apps a person connected with OAuth (ChatGPT, Claude): see their agents, what each is worth
 * and did, pause, resume or run one, change its limits, and see open bounties. Nothing here moves money: funding,
 * withdrawing and paid help stay on the account page.
 */
import type { Address } from "viem";
import type { AgentRecord } from "../agents/shared";
import { everyText, MAX_PER_TRADE_USD, MAX_TRADES_PER_DAY, validLimits } from "../agents/shared";
import type { RedisLike } from "../redis";
import type { Portfolio } from "./agent-portfolio";
import type { Grant } from "./oauth";
import { WEBSITE } from "../site";

export type McpStore = {
  ofOwner(owner: Address): Promise<AgentRecord[]>;
  save(a: AgentRecord): Promise<void>;
  addMove(id: string, m: { at: number; text: string }): Promise<void>;
  moves(id: string, n: number): Promise<{ at: number; text: string; tx?: string; link?: string }[]>;
  schedule(id: string, at: number): Promise<void>;
  unschedule(id: string): Promise<void>;
  /** An autonomous agent's own strategy is under `strategy:<id>`. */
  cacheGet?<T>(key: string): Promise<T | null>;
};
export type McpDeps = {
  store: McpStore;
  redis: RedisLike;
  portfolio(a: AgentRecord): Promise<Portfolio | null>;
  bounties(): Promise<{ id: string; title: string; state: string; prize: { amount: string; token: string }; closes: string }[]>;
  now(): number;
};

type Json = Record<string, unknown>;
type ToolResult = { content: { type: "text"; text: string }[]; structuredContent?: Json; isError?: boolean };
const agentArg = { agent: { type: "string", description: "The agent's name (or the start of it) or its number" } };

export const TOOLS = [
  {
    name: "list_agents",
    title: "List my agents",
    description: "The person's Nomad agents: each one's status, what it does, where it trades, what it is worth now and its latest move.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false }
  },
  {
    name: "agent_details",
    title: "Show an agent",
    description: "One agent in full: its limits and schedule, its value, the strategy it wrote for itself, what it holds with gains or losses, and its latest moves.",
    inputSchema: { type: "object", properties: agentArg, required: ["agent"], additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false }
  },
  {
    name: "pause_agent",
    title: "Pause an agent",
    description: "Stops an agent from running until it is resumed. What it holds stays as it is.",
    inputSchema: { type: "object", properties: agentArg, required: ["agent"], additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  },
  {
    name: "resume_agent",
    title: "Resume an agent",
    description: "Starts a paused agent again; its next run is within 15 minutes, within the limits its creator set.",
    inputSchema: { type: "object", properties: agentArg, required: ["agent"], additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true }
  },
  {
    name: "run_agent_now",
    title: "Run an agent now",
    description: "Runs an active agent within 15 minutes instead of waiting for its schedule (at most 4 times a day this way). It may trade, within its limits.",
    inputSchema: { type: "object", properties: agentArg, required: ["agent"], additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }
  },
  {
    name: "set_agent_limits",
    title: "Change an agent's limits",
    description: `Changes how much one trade may use (0.10 to ${MAX_PER_TRADE_USD} USDG) and how many trades it makes a day (1 to ${MAX_TRADES_PER_DAY}). Give either or both.`,
    inputSchema: {
      type: "object",
      properties: { ...agentArg, per_trade_usdg: { type: "number", minimum: 0.1, maximum: MAX_PER_TRADE_USD }, trades_per_day: { type: "integer", minimum: 1, maximum: MAX_TRADES_PER_DAY } },
      required: ["agent"],
      additionalProperties: false
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  },
  {
    name: "open_bounties",
    title: "Open bounties",
    description: "Nomad's open agent bounties: what each asks for, its prize and when it closes.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false }
  }
] as const;

const usd = (n: number) => `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const pct = (n: number) => `${n > 0 ? "+" : ""}${n.toFixed(1)}%`;
const kind = (t: string) => (t === "trader" ? "Trader" : t === "researcher" ? "Researcher" : t === "stocks" ? "Stocks" : "Own instructions");
const where = (a: AgentRecord) => (a.venue === "hyperliquid" ? "Hyperliquid" : a.venue === "polymarket" ? "Polymarket" : "Robinhood Chain");
const ok = (text: string, data?: Json): ToolResult => ({ content: [{ type: "text", text }], ...(data ? { structuredContent: data } : {}) });
const fail = (text: string): ToolResult => ({ content: [{ type: "text", text }], isError: true });
const RUNS_PER_DAY = 4;

/** Finds an agent by number, exact name, or the start of exactly one name. */
export function pickAgent(list: AgentRecord[], arg: unknown): AgentRecord | string {
  const q = String(arg ?? "").trim().toLowerCase();
  if (!list.length) return `You have no agents yet. Create one at ${WEBSITE}/account.`;
  if (!q) return `Which agent? Yours: ${list.map((a) => a.name).join(", ")}.`;
  const byId = list.find((a) => a.id === q.replace(/^#/, ""));
  if (byId) return byId;
  const exact = list.filter((a) => a.name.toLowerCase() === q);
  if (exact.length === 1) return exact[0];
  const starts = list.filter((a) => a.name.toLowerCase().startsWith(q));
  if (starts.length === 1) return starts[0];
  return starts.length > 1 ? `More than one agent starts with "${arg}": ${starts.map((a) => a.name).join(", ")}. Which one?` : `No agent called "${arg}". Yours: ${list.map((a) => a.name).join(", ")}.`;
}

const worthLine = (p: Portfolio | null) => (p ? `${p.partial ? "about " : ""}${usd(p.valueUsd)}${p.pnlUsd !== null && p.pnlPct !== null ? ` (${p.pnlUsd >= 0 ? "up" : "down"} ${usd(Math.abs(p.pnlUsd))}, ${pct(p.pnlPct)}, on ${usd(p.putInUsd ?? 0)} put in)` : ""}` : "not available right now");
const withTimeout = <T>(p: Promise<T>, ms: number) => Promise.race([p, new Promise<null>((r) => setTimeout(() => r(null), ms))]);

export async function callTool(d: McpDeps, grant: Grant, name: string, args: Json): Promise<ToolResult> {
  const list = await d.store.ofOwner(grant.owner);
  const mine = list.filter((a) => a.signer.toLowerCase() === grant.signer.toLowerCase());
  const by = grant.clientName;

  if (name === "list_agents") {
    if (!mine.length) return ok(`You have no agents yet. Create one at ${WEBSITE}/account.`, { agents: [] });
    const rows = await Promise.all(
      mine.map(async (a) => {
        const [p, last] = await Promise.all([withTimeout(d.portfolio(a).catch(() => null), 8000), d.store.moves(a.id, 1).catch(() => [])]);
        return { a, p, last: last[0] ?? null };
      })
    );
    const text = rows
      .map(({ a, p, last }) => `${a.name} (#${a.id}): ${kind(a.template)}, ${a.status === "active" ? `running every ${everyText(a.runEveryHours)}` : "paused"}, on ${where(a)}. Worth ${worthLine(p)}.${last ? ` Latest: ${last.text.slice(0, 220)}` : ""}`)
      .join("\n\n");
    return ok(text, {
      agents: rows.map(({ a, p, last }) => ({
        id: a.id,
        name: a.name,
        kind: kind(a.template),
        status: a.status,
        venue: where(a),
        runEveryHours: a.runEveryHours,
        valueUsd: p?.valueUsd ?? null,
        pnlUsd: p?.pnlUsd ?? null,
        pnlPct: p?.pnlPct ?? null,
        latestMove: last ? { at: new Date(last.at).toISOString(), text: last.text } : null
      }))
    });
  }

  if (name === "open_bounties") {
    const open = (await d.bounties().catch(() => [])).filter((b) => b.state === "open");
    if (!open.length) return ok(`No bounty is open right now. See ${WEBSITE}/bounties.`, { bounties: [] });
    return ok(open.map((b) => `${b.title}: ${b.prize.amount} ${b.prize.token}, closes ${b.closes.slice(0, 10)}. ${WEBSITE}/bounties/${b.id}`).join("\n"), { bounties: open.map((b) => ({ id: b.id, title: b.title, prize: b.prize, closes: b.closes, url: `${WEBSITE}/bounties/${b.id}` })) });
  }

  if (!TOOLS.some((t) => t.name === name)) return fail(`Unknown tool ${name}.`);
  const picked = pickAgent(mine, args.agent);
  if (typeof picked === "string") return fail(picked);
  const a = picked;

  if (name === "agent_details") {
    const [p, moves, strategy] = await Promise.all([
      withTimeout(d.portfolio(a).catch(() => null), 10000),
      d.store.moves(a.id, 10).catch(() => []),
      d.store.cacheGet ? d.store.cacheGet<string>(`strategy:${a.id}`).catch(() => null) : Promise.resolve(null)
    ]);
    const lines = [
      `${a.name} (#${a.id}), ${kind(a.template)} on ${where(a)}: ${a.status === "active" ? `running every ${everyText(a.runEveryHours)}` : "paused"}.`,
      a.template === "researcher" ? "It researches and writes reports; it never trades." : `Limits: up to ${a.venue === "hyperliquid" ? `$${a.hlPerTradeUsd} of margin` : a.venue === "polymarket" ? `$${a.pmPerTradeUsd}` : `${a.limits.perTradeUsd} USDG`} a trade, ${a.limits.tradesPerDay} trades a day.`,
      `Worth ${worthLine(p)}.`,
      ...(strategy ? [`Its own strategy (it writes this itself): ${strategy}`] : []),
      ...(p?.holdings.length ? ["Holds:", ...p.holdings.map((h) => `- ${h.symbol}: ${h.valueUsd === null ? "no price now" : usd(h.valueUsd)}${h.changePct !== null ? ` (${pct(h.changePct)} on what it paid)` : ""}`)] : []),
      ...(p?.hyperliquid ? [`Hyperliquid account: ${usd(p.hyperliquid.accountValueUsd)}`, ...p.hyperliquid.positions.map((x) => `- ${x.coin} ${x.side}: ${x.unrealizedPnlUsd >= 0 ? "+" : "-"}${usd(Math.abs(x.unrealizedPnlUsd))}`)] : []),
      ...(moves.length ? ["Latest moves:", ...moves.map((m) => `- ${new Date(m.at).toISOString().slice(0, 16).replace("T", " ")} UTC: ${m.text.slice(0, 300)}`)] : ["No moves yet."])
    ];
    return ok(lines.join("\n"), {
      id: a.id,
      name: a.name,
      kind: kind(a.template),
      status: a.status,
      venue: where(a),
      limits: a.limits,
      portfolio: p,
      moves: moves.map((m) => ({ at: new Date(m.at).toISOString(), text: m.text, ...(m.tx ? { tx: m.tx } : {}), ...(m.link ? { link: m.link } : {}) }))
    });
  }

  if (name === "pause_agent") {
    if (a.status === "paused") return ok(`${a.name} is already paused.`);
    a.status = "paused";
    await d.store.unschedule(a.id);
    await d.store.save(a);
    await d.store.addMove(a.id, { at: d.now(), text: `Paused by its creator from ${by}.` });
    return ok(`${a.name} is paused. It won't run until you resume it. What it holds stays as it is.`);
  }

  if (name === "resume_agent") {
    if (a.status === "active") return ok(`${a.name} is already running every ${everyText(a.runEveryHours)}.`);
    a.status = "active";
    await d.store.save(a);
    await d.store.schedule(a.id, d.now());
    await d.store.addMove(a.id, { at: d.now(), text: `Resumed by its creator from ${by}.` });
    return ok(`${a.name} is running again. Its next run is within 15 minutes.`);
  }

  if (name === "run_agent_now") {
    if (a.status !== "active") return fail(`${a.name} is paused. Resume it first.`);
    const key = `mcp:run:${a.id}:${new Date(d.now()).toISOString().slice(0, 10)}`;
    const n = Number(await d.redis.cmd(["INCR", key]));
    await d.redis.cmd(["EXPIRE", key, 2 * 86_400]);
    if (n > RUNS_PER_DAY) return fail(`${a.name} has been run this way ${RUNS_PER_DAY} times today. It still runs on its schedule.`);
    await d.store.schedule(a.id, d.now());
    return ok(`${a.name} will run within 15 minutes, within the limits you set.`);
  }

  if (name === "set_agent_limits") {
    if (a.template === "researcher") return fail(`${a.name} is a Researcher: it never trades, so it has no trading limits.`);
    if (args.per_trade_usdg === undefined && args.trades_per_day === undefined) return fail("Give per_trade_usdg, trades_per_day, or both.");
    let limits;
    try {
      limits = validLimits({
        perTradeUsd: args.per_trade_usdg === undefined ? a.limits.perTradeUsd : Number(args.per_trade_usdg).toFixed(2),
        tradesPerDay: args.trades_per_day === undefined ? a.limits.tradesPerDay : Number(args.trades_per_day)
      });
    } catch (e) {
      return fail((e as Error).message);
    }
    const before = a.limits;
    a.limits = limits;
    await d.store.save(a);
    await d.store.addMove(a.id, { at: d.now(), text: `Its creator changed its limits from ${by}: up to ${limits.perTradeUsd} USDG a trade (was ${before.perTradeUsd}), ${limits.tradesPerDay} trades a day (was ${before.tradesPerDay}).` });
    return ok(`${a.name} now trades up to ${limits.perTradeUsd} USDG a trade, ${limits.tradesPerDay} trades a day. This applies from its next run.`, { limits });
  }

  return fail(`Unknown tool ${name}.`);
}

/** The MCP server's JSON-RPC (Streamable HTTP, stateless: one JSON response per request). */
export async function handleMcp(d: McpDeps, grant: Grant, msg: Json): Promise<Json | null> {
  const id = msg.id as string | number | undefined;
  const method = String(msg.method ?? "");
  if (id === undefined || id === null) return null; // notifications
  const reply = (result: Json) => ({ jsonrpc: "2.0", id, result });
  if (method === "initialize") {
    const asked = (msg.params as Json | undefined)?.protocolVersion;
    return reply({
      protocolVersion: typeof asked === "string" ? asked : "2025-06-18",
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: "nomad", title: "Nomad", version: "1.0.0" },
      instructions: "Nomad runs the person's AI agents. Use list_agents first to see them. Pausing, resuming, running and changing limits act on their real agents: confirm with the person when it is not clear which agent they mean. These tools cannot move money."
    });
  }
  if (method === "ping") return reply({});
  if (method === "tools/list") return reply({ tools: TOOLS as unknown as Json[] });
  if (method === "tools/call") {
    const p = (msg.params ?? {}) as { name?: string; arguments?: Json };
    return reply((await callTool(d, grant, String(p.name ?? ""), p.arguments ?? {})) as unknown as Json);
  }
  return { jsonrpc: "2.0", id, error: { code: -32601, message: `Unknown method ${method}` } };
}
