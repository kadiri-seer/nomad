/**
 * Listings (lib/server/listings.ts). GET: every listing, for the Add page and apps. POST {domain}: check the
 * nomad.json that domain serves and list it, or answer every problem found. No sign-in: serving the file from the
 * domain is what shows the project controls it.
 */
import { CORS } from "@/lib/server/oauth";
import { rateLimited } from "@/lib/server/account-routes";
import { redisFromEnv } from "@/lib/redis";
import { checkListing, listingStore, listingSummary, ListingError } from "@/lib/server/listings";
import { veninCheck } from "@/lib/server/venin-check";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS });
}

export async function GET() {
  const redis = redisFromEnv();
  if (!redis) return Response.json({ listings: [] }, { headers: CORS });
  const all = await listingStore(redis).all().catch(() => []);
  return Response.json({ listings: all.map(listingSummary) }, { headers: { ...CORS, "cache-control": "public, max-age=60" } });
}

export async function POST(req: Request) {
  if (await rateLimited(req, "listings-submit", 5)) return Response.json({ error: "Too many checks. Wait a minute." }, { status: 429, headers: CORS });
  const redis = redisFromEnv();
  if (!redis) return Response.json({ error: "Listings aren't switched on here yet." }, { status: 503, headers: CORS });
  let b: { domain?: unknown };
  try {
    b = await req.json();
  } catch {
    return Response.json({ error: "Not JSON." }, { status: 400, headers: CORS });
  }
  try {
    const checked = await checkListing(String(b.domain ?? ""), { venin: async (p, t) => (await veninCheck(p, t)).planted });
    const saved = await listingStore(redis).save(checked);
    return Response.json({ listing: listingSummary(saved) }, { headers: CORS });
  } catch (e) {
    if (e instanceof ListingError) return Response.json({ error: e.message, problems: e.problems }, { status: e.status, headers: CORS });
    return Response.json({ error: "The check didn't finish. Nothing was listed. Try again." }, { status: 502, headers: CORS });
  }
}
