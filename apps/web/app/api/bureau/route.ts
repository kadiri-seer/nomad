import { json, rateLimited } from "@/lib/server/account-routes";
import { agentEnv } from "@/lib/server/agent-api";
import { bureauCheck } from "@/lib/server/bureau";

export const dynamic = "force-dynamic";

/** Tokyo Futuro's Bureau work check for one ERC-8004 agent id (public data), kept ten minutes. */
export async function GET(req: Request) {
  if (await rateLimited(req, "bureau", 30)) return json({ error: "Too many requests. Wait a minute." }, 429);
  const id = new URL(req.url).searchParams.get("id") ?? "";
  if (!/^\d{1,12}$/.test(id)) return json({ error: "id is an agent id, like 26287." }, 400);
  const env = agentEnv();
  const key = `bureau:${id}`;
  const kept = env ? await env.store.cacheGet<unknown>(key).catch(() => null) : null;
  if (kept) return json({ check: kept });
  const check = await bureauCheck(id);
  // Nothing is kept when the Bureau could not answer, so the next visit asks again.
  if (check && env) await env.store.cacheSet(key, check, 600).catch(() => undefined);
  return json({ check });
}
