/** Token revocation (RFC 7009): an app (or a person disconnecting it) forgets a token. */
import { oauthRedis } from "@/lib/server/mcp-env";
import { CORS, revoke } from "@/lib/server/oauth";

export const dynamic = "force-dynamic";

export function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS });
}

export async function POST(req: Request) {
  const r = oauthRedis();
  const form = new URLSearchParams(await req.text().catch(() => ""));
  const t = form.get("token");
  if (r && t) await revoke(r, t);
  return new Response(null, { status: 200, headers: CORS });
}
