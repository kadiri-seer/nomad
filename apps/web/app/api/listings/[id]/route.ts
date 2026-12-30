/** One listing, by its id or its project's domain: what `nomad add` reads (the checked manifest, checks and skill). */
import { CORS } from "@/lib/server/oauth";
import { redisFromEnv } from "@/lib/redis";
import { isBlocked, listingStore, listingSummary } from "@/lib/server/listings";

export const dynamic = "force-dynamic";

export function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS });
}

export async function GET(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  const redis = redisFromEnv();
  if (!redis) return Response.json({ error: "Listings aren't switched on here yet." }, { status: 503, headers: CORS });
  const { id } = await ctx.params;
  const q = decodeURIComponent(id).toLowerCase().slice(0, 253);
  const store = listingStore(redis);
  const l = q.includes(".") ? await store.byDomain(q) : await store.get(q);
  if (!l || isBlocked(l)) return Response.json({ error: `Nothing is listed as "${q}" on Nomad.` }, { status: 404, headers: CORS });
  const { agentTools: _a, ...rest } = l;
  return Response.json({ ...rest, summary: listingSummary(l) }, { headers: { ...CORS, "cache-control": "public, max-age=60" } });
}
