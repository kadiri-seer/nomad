/** Dynamic client registration (RFC 7591) for apps connecting to Nomad's MCP server. */
import { rateLimited } from "@/lib/server/account-routes";
import { oauthRedis } from "@/lib/server/mcp-env";
import { CORS, registerClient, SCOPE } from "@/lib/server/oauth";

export const dynamic = "force-dynamic";

export function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS });
}

export async function POST(req: Request) {
  if (await rateLimited(req, "oauth-register", 20)) return Response.json({ error: "slow_down", error_description: "Too many registrations. Wait a minute." }, { status: 429, headers: CORS });
  const r = oauthRedis();
  if (!r) return Response.json({ error: "server_error" }, { status: 503, headers: CORS });
  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "invalid_client_metadata", error_description: "Send JSON." }, { status: 400, headers: CORS });
  }
  try {
    const c = await registerClient(r, body);
    return Response.json(
      { client_id: c.id, client_id_issued_at: Math.floor(c.createdAt / 1000), client_name: c.name, redirect_uris: c.redirectUris, grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none", scope: SCOPE },
      { status: 201, headers: CORS }
    );
  } catch (e) {
    return Response.json({ error: "invalid_redirect_uri", error_description: (e as Error).message }, { status: 400, headers: CORS });
  }
}
