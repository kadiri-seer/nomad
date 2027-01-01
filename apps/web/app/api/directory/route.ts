/** Search the public APIs Nomad can add by name (lib/directory), with listed projects first. Read-only, no sign-in. */
import { CORS } from "@/lib/server/oauth";
import { rateLimited } from "@/lib/server/account-routes";
import { redisFromEnv } from "@/lib/redis";
import { ATTRIBUTION, DIRECTORY, directorySummary, searchDirectory } from "@/lib/directory";
import { listingStore, listingSummary } from "@/lib/server/listings";

export const dynamic = "force-dynamic";

export function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS });
}

export async function GET(req: Request) {
  if (await rateLimited(req, "directory", 120)) return Response.json({ error: "Too many requests. Wait a minute." }, { status: 429, headers: CORS });
  const q = (new URL(req.url).searchParams.get("q") ?? "").slice(0, 100);
  const limit = Math.max(1, Math.min(40, Number(new URL(req.url).searchParams.get("limit")) || 20));
  const words = q.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 1);
  const redis = redisFromEnv();
  const listed = redis && words.length ? (await listingStore(redis).all().catch(() => [])).filter((l) => l.status === "listed" && words.some((w) => `${l.manifest.id} ${l.manifest.name} ${l.manifest.description}`.toLowerCase().includes(w))) : [];
  return Response.json(
    {
      listed: listed.slice(0, 10).map(listingSummary),
      apis: searchDirectory(q, limit).map(directorySummary),
      total: DIRECTORY.apis.length,
      attribution: ATTRIBUTION
    },
    { headers: { ...CORS, "cache-control": "public, max-age=300" } }
  );
}
