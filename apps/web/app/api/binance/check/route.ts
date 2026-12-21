/**
 * Temporary: what Binance's agent MCP server offers before signing in (its tools and their inputs, and its sign-in
 * settings). Public information only; nothing is signed and no account is touched. Removed once the build is done.
 */
import { json, rateLimited } from "@/lib/server/account-routes";
import { mcpClient } from "@/lib/server/mcp";

export const dynamic = "force-dynamic";
const URL_ = "https://agent.binance.com/mcp/agentic";

export async function GET(req: Request) {
  if (await rateLimited(req, "binance-check", 5)) return json({ error: "Too many requests." }, 429);
  const q = new URL(req.url).searchParams;
  const out: Record<string, unknown> = {};
  for (const p of ["/.well-known/oauth-protected-resource/mcp/agentic", "/.well-known/oauth-protected-resource", "/.well-known/oauth-authorization-server"]) {
    const r = await fetch(`https://agent.binance.com${p}`, { cache: "no-store", signal: AbortSignal.timeout(15_000) }).catch(() => null);
    out[p] = r ? { status: r.status, body: (await r.text()).slice(0, 1500) } : "no answer";
  }
  const probe = await fetch(URL_, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "nomad-check", version: "1" } } }), cache: "no-store", signal: AbortSignal.timeout(15_000) }).catch(() => null);
  out.initialize = probe ? { status: probe.status, wwwAuthenticate: probe.headers.get("www-authenticate"), body: (await probe.text()).slice(0, 800) } : "no answer";
  try {
    const c = mcpClient(URL_, { headers: {}, timeoutMs: 20_000 });
    const tools = await c.listTools();
    const name = q.get("tool");
    out.tools = name ? tools.filter((t) => t.name === name) : tools.map((t) => ({ name: t.name, description: String(t.description ?? "").slice(0, 160) }));
  } catch (e) {
    out.toolsError = (e as Error).message.slice(0, 300);
  }
  for (const u of ["https://api.binance.com/api/v3/ticker/price?symbol=BTCUSDT", "https://data-api.binance.vision/api/v3/ticker/price?symbol=BTCUSDT"]) {
    const r = await fetch(u, { cache: "no-store", signal: AbortSignal.timeout(10_000) }).catch((e: Error) => ({ status: 0, text: async () => e.message }) as unknown as Response);
    out[u] = { status: r.status, body: (await r.text()).slice(0, 200) };
  }
  out.region = process.env.VERCEL_REGION ?? null;
  return json(out);
}
