/** OAuth discovery for apps connecting to Nomad's MCP server (see lib/server/oauth.ts). */
import { CORS, authServerMetadata } from "@/lib/server/oauth";

export const dynamic = "force-dynamic";

export function GET() {
  return Response.json(authServerMetadata(), { headers: { ...CORS, "cache-control": "public, max-age=3600" } });
}

export function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS });
}
