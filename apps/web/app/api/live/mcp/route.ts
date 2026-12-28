/**
 * Nomad Live as an MCP server (Streamable HTTP, stateless JSON, no sign-in): any agent can read the live feed of
 * Nomad agents' actions and check an action against Nomad's guardrails before it acts. Read-only: nothing here signs,
 * sends or keeps anything.
 */
import { CORS } from "@/lib/server/oauth";
import { rateLimited } from "@/lib/server/account-routes";
import { liveSnapshot } from "@/lib/server/live";
import { liveDeps } from "@/lib/server/live-env";
import { checkAction, parseCheck } from "@/lib/live/shared";
import { agentEnv } from "@/lib/server/agent-api";
import { lookupScore } from "@/lib/server/score";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const PROTOCOL = "2025-06-18";
const POLICY_SCHEMA = {
  type: "object",
  properties: {
    maxPerActionUsd: { type: "number", description: "The most one action may move, in USD" },
    actionsPerDay: { type: "number" },
    usedToday: { type: "number" },
    allowedVenues: { type: "array", items: { type: "string" } },
    maxPriceImpactPct: { type: "number", description: "Defaults to 2" },
    allowedRecipients: { type: "array", items: { type: "string" } },
    allowShort: { type: "boolean" },
    allowLeverage: { type: "boolean" }
  },
  required: ["maxPerActionUsd"]
};
const ACTION_SCHEMA = {
  type: "object",
  properties: {
    kind: { type: "string", enum: ["trade", "payment", "transfer", "bet", "approval", "other"] },
    usd: { type: "number" },
    venue: { type: "string" },
    side: { type: "string", enum: ["buy", "sell", "short"] },
    priceImpactPct: { type: "number" },
    leverage: { type: "number" },
    recipient: { type: "string" }
  },
  required: ["kind", "usd"]
};

const TOOLS = [
  { name: "live_feed", description: "Recent runs of Nomad's house agents and opted-in agents: each step with the service that did it (checks, memory, payments, trades, blocked limits), what the run did, and transaction hashes.", inputSchema: { type: "object", properties: { limit: { type: "number", description: "Runs to return, 1 to 40" } } }, annotations: { readOnlyHint: true } },
  { name: "live_agents", description: "Nomad Live's scoreboard: each agent's runs, actions, trades, blocked checks, win rate and realized result where tracked, and the services it used.", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } },
  { name: "live_totals", description: "Nomad's running totals: active agents, runs, actions, trades, blocked checks, calls by service, and $NOMAD spent on agents and burned.", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } },
  { name: "check_agent", description: "An agent's Nomad Score, the credit score for AI agents (0 to 1000, with its band and five parts: track record, discipline, results, reliability, identity), by its wallet, its Nomad id or its Nomad Guard id. Check it before your app trusts an agent with money. Read-only.", inputSchema: { type: "object", properties: { agent: { type: "string", description: "The agent's wallet (0x...), Nomad id, or guard id (g_...)" } }, required: ["agent"] }, annotations: { readOnlyHint: true } },
  { name: "check_action", description: "Checks an action against a spending policy with Nomad's guardrails (per-action limit, daily limit, venues, price impact, no shorting or leverage, recipients, no approvals). Returns allowed, the rules checked and why not. Signs and sends nothing.", inputSchema: { type: "object", properties: { policy: POLICY_SCHEMA, action: ACTION_SCHEMA }, required: ["policy", "action"] }, annotations: { readOnlyHint: true } }
];

type Msg = { jsonrpc?: string; id?: unknown; method?: string; params?: Record<string, unknown> };
const text = (v: unknown) => ({ content: [{ type: "text", text: JSON.stringify(v) }] });

async function handle(m: Msg): Promise<unknown> {
  const id = m.id ?? null;
  const ok = (result: unknown) => ({ jsonrpc: "2.0", id, result });
  const err = (code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } });
  if (m.id === undefined && m.method?.startsWith("notifications/")) return null;
  switch (m.method) {
    case "initialize":
      return ok({ protocolVersion: PROTOCOL, capabilities: { tools: {} }, serverInfo: { name: "nomad-live", version: "1.0.0" }, instructions: "Read Nomad agents' live actions, and check an action against a spending policy before acting. Read-only." });
    case "ping":
      return ok({});
    case "tools/list":
      return ok({ tools: TOOLS });
    case "tools/call": {
      const name = m.params?.name;
      const args = (m.params?.arguments ?? {}) as Record<string, unknown>;
      if (name === "check_action") {
        const p = parseCheck(args);
        if ("error" in p) return ok({ ...text({ error: p.error }), isError: true });
        return ok(text(checkAction(p.policy, p.action)));
      }
      if (name === "check_agent") {
        const env = agentEnv();
        const who = String(args.agent ?? "").slice(0, 80);
        if (!env || !who) return ok({ ...text({ error: env ? "Give the agent's wallet or id." : "Nomad Score isn't set up here." }), isError: true });
        const r = await lookupScore(env.store, env.redis, who);
        if (!r) return ok(text({ found: false, note: "No agent with that wallet or id is on Nomad. That says nothing good or bad about it." }));
        if ("private" in r) return ok(text({ found: true, private: true, name: r.name, note: "Its creator keeps its record private." }));
        const c = r.card;
        return ok(text({ found: true, name: c.name, score: c.value, band: c.band, reason: c.reason ?? null, selfReported: c.selfReported, parts: c.parts.map((p) => ({ part: p.label, points: p.points, max: p.max, note: p.note })), identity: c.identity, onchain: c.onchain, page: c.page, version: c.version }));
      }
      if (name !== "live_feed" && name !== "live_agents" && name !== "live_totals") return err(-32602, "Unknown tool.");
      const d = liveDeps();
      if (!d) return ok({ ...text({ error: "Nomad Live isn't set up here." }), isError: true });
      const snap = await liveSnapshot(d);
      if (name === "live_agents") return ok(text({ agents: snap.agents, at: snap.at }));
      if (name === "live_totals") return ok(text({ totals: snap.totals, at: snap.at }));
      const n = Math.max(1, Math.min(40, Math.floor(Number(args.limit) || 10)));
      return ok(text({ runs: snap.runs.slice(0, n), at: snap.at }));
    }
    default:
      return err(-32601, "Method not found.");
  }
}

export function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS });
}

export function GET() {
  return new Response("Nomad Live's MCP server. POST JSON-RPC here; see https://www.thenomad.website/docs/agents#live-api.", { status: 405, headers: { ...CORS, allow: "POST, OPTIONS", "content-type": "text/plain; charset=utf-8" } });
}

export async function POST(req: Request) {
  if (await rateLimited(req, "live-mcp", 300)) return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "Too many requests. Wait a minute." } }, { status: 429, headers: CORS });
  const body = await req.json().catch(() => undefined);
  if (body === undefined) return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, { status: 400, headers: CORS });
  const msgs = (Array.isArray(body) ? body : [body]).slice(0, 20) as Msg[];
  const out = (await Promise.all(msgs.map((m) => handle(m ?? {}).catch((e) => ({ jsonrpc: "2.0", id: m?.id ?? null, error: { code: -32603, message: String((e as Error).message ?? e).slice(0, 200) } }))))).filter((x) => x !== null);
  if (!out.length) return new Response(null, { status: 202, headers: CORS });
  return Response.json(Array.isArray(body) ? out : out[0], { headers: CORS });
}
