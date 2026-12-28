/**
 * Nomad Live's feed, for the /live page and for any agent or app (read-only, no sign-in): Nomad's house agents and
 * agents whose creators opted in, their recent runs with each step attributed to the service that did it, a
 * scoreboard, and Nomad's running totals. ?part=agents|runs|totals|guarded returns one part (guarded: agents running
 * anywhere whose Nomad Guard reports to Live, as the guard reported it).
 */
import { CORS } from "@/lib/server/oauth";
import { rateLimited } from "@/lib/server/account-routes";
import { liveSnapshot } from "@/lib/server/live";
import { liveDeps } from "@/lib/server/live-env";
import { guardedSnapshot } from "@/lib/server/guard-live";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS });
}

export async function GET(req: Request) {
  if (await rateLimited(req, "live", 120)) return Response.json({ error: "Too many requests. Wait a minute." }, { status: 429, headers: CORS });
  const d = liveDeps();
  if (!d) return Response.json({ error: "Nomad Live isn't set up here." }, { status: 503, headers: CORS });
  const snap = await liveSnapshot(d);
  const part = new URL(req.url).searchParams.get("part");
  if (part === "guarded") return Response.json({ ...(await guardedSnapshot(d.redis)), at: Date.now() }, { headers: { ...CORS, "cache-control": "public, max-age=30" } });
  const body = part === "agents" ? { agents: snap.agents, at: snap.at } : part === "runs" ? { runs: snap.runs, at: snap.at } : part === "totals" ? { totals: snap.totals, at: snap.at } : snap;
  return Response.json(body, { headers: { ...CORS, "cache-control": "public, max-age=30" } });
}
