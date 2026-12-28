/**
 * Nomad Score for one agent, by its Nomad id, its wallet, or its guard's id (read-only, no sign-in): the number, its
 * band, the five parts and what they came from. Private agents answer that their creator keeps the record private.
 */
import { CORS } from "@/lib/server/oauth";
import { rateLimited } from "@/lib/server/account-routes";
import { agentEnv } from "@/lib/server/agent-api";
import { lookupScore } from "@/lib/server/score";

export const dynamic = "force-dynamic";

export function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS });
}

export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  if (await rateLimited(req, "score", 120)) return Response.json({ error: "Too many requests. Wait a minute." }, { status: 429, headers: CORS });
  const env = agentEnv();
  if (!env) return Response.json({ error: "Nomad Score isn't set up here." }, { status: 503, headers: CORS });
  const { id } = await ctx.params;
  const r = await lookupScore(env.store, env.redis, decodeURIComponent(id).slice(0, 80));
  if (!r) return Response.json({ error: "No agent with that id or wallet is on Nomad." }, { status: 404, headers: CORS });
  if ("private" in r) return Response.json({ private: true, name: r.name, note: "Its creator keeps its record private. Creators can show it by putting the agent on Nomad Live." }, { headers: CORS });
  return Response.json(r.card, { headers: { ...CORS, "cache-control": "public, max-age=60" } });
}
