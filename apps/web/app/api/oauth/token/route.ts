/** The OAuth token endpoint: a code with its PKCE verifier, or a refresh token, for tokens. */
import { rateLimited } from "@/lib/server/account-routes";
import { oauthRedis } from "@/lib/server/mcp-env";
import { CORS, exchange, OAuthError } from "@/lib/server/oauth";

export const dynamic = "force-dynamic";

export function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS });
}

export async function POST(req: Request) {
  const headers = { ...CORS, "cache-control": "no-store" };
  if (await rateLimited(req, "oauth-token", 60)) return Response.json({ error: "slow_down" }, { status: 429, headers });
  const r = oauthRedis();
  if (!r) return Response.json({ error: "server_error" }, { status: 503, headers });
  const type = req.headers.get("content-type") ?? "";
  let form: URLSearchParams;
  try {
    form = type.includes("application/json") ? new URLSearchParams(Object.entries((await req.json()) as Record<string, string>).map(([k, v]) => [k, String(v)])) : new URLSearchParams(await req.text());
  } catch {
    return Response.json({ error: "invalid_request" }, { status: 400, headers });
  }
  try {
    return Response.json(await exchange(r, form), { headers });
  } catch (e) {
    if (e instanceof OAuthError) return Response.json({ error: e.code, error_description: e.message }, { status: 400, headers });
    return Response.json({ error: "server_error" }, { status: 500, headers });
  }
}
