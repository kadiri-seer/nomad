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

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Nomad connector</title>
<style>body{font:16px/1.55 system-ui,-apple-system,sans-serif;max-width:560px;margin:0 auto;padding:48px 22px;color:#141412;background:#efede6}h1{font-size:24px;margin:0 0 10px}code{background:#fff;border:1px solid #d9d6cc;border-radius:8px;padding:10px 12px;display:block;margin:14px 0;word-break:break-all;font-size:15px}p,li{color:#3d3b36}ol{padding-left:20px}a{color:#1d5cff}@media(prefers-color-scheme:dark){body{background:#141412;color:#efede6}p,li{color:#c9c6bc}code{background:#1f1f1c;border-color:#34332f;color:#efede6}}</style></head>
<body><h1>This is Nomad's connector address</h1><p>It isn't a page to open. Paste it into ChatGPT or Claude to manage your Nomad agents from chat:</p><code>${WEBSITE}/mcp</code>
<ol><li><strong>Claude:</strong> Settings, Connectors, Add custom connector.</li><li><strong>ChatGPT:</strong> Settings, Apps, Advanced settings, Developer mode, then Create app.</li></ol>
<p>You'll sign in with Google and tap Allow. It can see and manage your agents, never move your money.</p><p><a href="${WEBSITE}/account">Go to your Nomad account</a></p></body></html>`;

/** In a browser: a page saying what this address is. For apps: no server-to-client stream, so 405. */
export function GET(req: Request) {
  if ((req.headers.get("accept") ?? "").includes("text/html")) return new Response(PAGE, { headers: { "content-type": "text/html; charset=utf-8" } });
  return new Response("Use POST.", { status: 405, headers: { ...CORS, allow: "POST, OPTIONS", "content-type": "text/plain; charset=utf-8" } });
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
