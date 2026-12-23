/**
 * Temporary: what IBKR's MCP server offers before signing in (its sign-in settings and, if open, its tools). Public
 * information only; nothing is signed and no account is touched. Removed once the build is done.
 */
import { json, rateLimited } from "@/lib/server/account-routes";
import { mcpClient } from "@/lib/server/mcp";

export const dynamic = "force-dynamic";
export const preferredRegion = ["iad1"];
const MCP = "https://api.ibkr.com/v1/api/mcp-public";

const get = async (u: string) => {
  const r = await fetch(u, { cache: "no-store", redirect: "manual", signal: AbortSignal.timeout(15_000) }).catch((e) => ({ error: String(e) }) as const);
  if ("error" in r) return r;
  return { status: r.status, location: r.headers.get("location"), body: (await r.text()).slice(0, 2500) };
};

export async function GET(req: Request) {
  if (await rateLimited(req, "ibkr-check", 5)) return json({ error: "Too many requests." }, 429);
  const out: Record<string, unknown> = {};
  const probe = await fetch(MCP, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "nomad-check", version: "1" } } }), cache: "no-store", signal: AbortSignal.timeout(15_000) }).catch(() => null);
  const www = probe?.headers.get("www-authenticate") ?? null;
  out.initialize = probe ? { status: probe.status, wwwAuthenticate: www, body: (await probe.text()).slice(0, 800) } : "no answer";
  const pr = [www?.match(/resource_metadata="([^"]+)"/)?.[1], "https://api.ibkr.com/.well-known/oauth-protected-resource/v1/api/mcp-public", "https://api.ibkr.com/.well-known/oauth-protected-resource"].filter(Boolean) as string[];
  const servers = new Set<string>();
  for (const u of [...new Set(pr)]) {
    const r = await get(u);
    out[u] = r;
    try {
      for (const s of (JSON.parse((r as { body: string }).body).authorization_servers ?? []) as string[]) servers.add(s);
    } catch {}
  }
  servers.add("https://api.ibkr.com");
  for (const s of servers) {
    const base = new URL(s);
    const path = base.pathname.replace(/\/$/, "");
    for (const u of [`${base.origin}/.well-known/oauth-authorization-server${path}`, `${base.origin}${path}/.well-known/openid-configuration`, `${base.origin}/.well-known/openid-configuration${path}`]) out[u] = await get(u);
  }
  try {
    const tools = await mcpClient(MCP, { timeoutMs: 20_000 }).listTools();
    out.tools = tools.map((t) => ({ name: t.name, description: String(t.description ?? "").slice(0, 160) }));
  } catch (e) {
    out.toolsError = (e as Error).message.slice(0, 300);
  }
  return json(out);
}
