/**
 * Nomad's MCP server for ChatGPT, Claude and other apps (Streamable HTTP, stateless JSON). Every request carries the
 * OAuth access token of a person who allowed the app on /oauth/authorize; without one it answers 401 with where to
 * sign in. The tools are in lib/server/nomad-mcp.ts and cannot move money.
 */
import { CORS, resourceMetadata, verifyAccess } from "@/lib/server/oauth";
import { handleMcp } from "@/lib/server/nomad-mcp";
import { mcpDeps } from "@/lib/server/mcp-env";
import { rateLimited } from "@/lib/server/account-routes";
import { WEBSITE } from "@/lib/site";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const challenge = () =>
  Response.json(
    { jsonrpc: "2.0", id: null, error: { code: -32001, message: "Sign in to Nomad first." } },
    { status: 401, headers: { ...CORS, "www-authenticate": `Bearer resource_metadata="${WEBSITE}/.well-known/oauth-protected-resource/mcp", scope="${resourceMetadata().scopes_supported[0]}"` } }
  );

export function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS });
}

/** No server-to-client stream: each request gets its whole answer in the response. */
export function GET() {
  return new Response("Use POST.", { status: 405, headers: { ...CORS, allow: "POST, OPTIONS" } });
}

export async function POST(req: Request) {
  if (await rateLimited(req, "mcp", 600)) return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "Too many requests. Wait a minute." } }, { status: 429, headers: CORS });
  const token = /^Bearer\s+(\S+)$/i.exec(req.headers.get("authorization") ?? "")?.[1];
  if (!token) return challenge();
  const d = mcpDeps();
  if (!d) return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "Nomad is not set up here." } }, { status: 503, headers: CORS });
  const grant = await verifyAccess(d.redis, token);
  if (!grant) return challenge();
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, { status: 400, headers: CORS });
  }
  const msgs = Array.isArray(body) ? body : [body];
  const out = (await Promise.all(msgs.map((m) => handleMcp(d, grant, (m ?? {}) as Record<string, unknown>).catch((e) => ({ jsonrpc: "2.0", id: (m as { id?: unknown })?.id ?? null, error: { code: -32603, message: String((e as Error).message ?? e).slice(0, 200) } }))))).filter((x) => x !== null);
  if (!out.length) return new Response(null, { status: 202, headers: CORS });
  return Response.json(Array.isArray(body) ? out : out[0], { headers: CORS });
}
