/** Nomad Guard's opt-in to Nomad Live: `nomad guard live --name ...` registers a guard and gets its id back. */
import { json, rateLimited } from "@/lib/server/account-routes";
import { redisFromEnv } from "@/lib/redis";
import { registerGuard } from "@/lib/server/guard-live";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  if (await rateLimited(req, "guard-register", 3)) return json({ error: "Too many tries. Wait a minute." }, 429);
  const redis = redisFromEnv();
  if (!redis) return json({ error: "Nomad Live isn't set up here." }, 503);
  const b = (await req.json().catch(() => null)) as { name?: unknown; secret?: unknown } | null;
  const r = await registerGuard(redis, b?.name, b?.secret);
  return "error" in r ? json(r, 400) : json(r);
}
