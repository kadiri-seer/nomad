/**
 * Clone an agent shown on Nomad Live: POST {id} keeps a deploy draft with its kind, instructions and limits for 24
 * hours and returns its id; the account page opens Create agent filled in, and the person checks and pays as usual.
 * Only house agents and agents whose creators opted in can be cloned.
 */
import { json, rateLimited } from "@/lib/server/account-routes";
import { draftStore } from "@/lib/server/agent-drafts";
import { cloneDraft, isHouse } from "@/lib/server/live";
import { liveDeps } from "@/lib/server/live-env";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  if (await rateLimited(req, "live-clone", 10)) return json({ error: "Too many tries. Wait a minute." }, 429);
  const d = liveDeps();
  if (!d) return json({ error: "Nomad Live isn't set up here." }, 503);
  const b = (await req.json().catch(() => null)) as { id?: unknown } | null;
  const id = typeof b?.id === "string" && /^\d{1,30}$/.test(b.id) ? b.id : null;
  if (!id) return json({ error: "Which agent? Send its id." }, 400);
  const a = await d.store.get(id).catch(() => null);
  if (!a || !(a.live || isHouse(a))) return json({ error: "That agent isn't on Nomad Live." }, 404);
  return json({ id: await draftStore(d.redis).put(cloneDraft(a)) });
}
