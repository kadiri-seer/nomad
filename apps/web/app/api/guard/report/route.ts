/** One signed report from Nomad Guard: what it decided for one money action (the service, the tool, allowed or refused, dollars). */
import { json, rateLimited } from "@/lib/server/account-routes";
import { redisFromEnv } from "@/lib/redis";
import { reportGuard } from "@/lib/server/guard-live";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  if (await rateLimited(req, "guard-report", 120)) return json({ error: "Too many reports. Wait a minute." }, 429);
  const redis = redisFromEnv();
  if (!redis) return json({ error: "Nomad Live isn't set up here." }, 503);
  const raw = (await req.text()).slice(0, 2000);
  const r = await reportGuard(redis, raw, req.headers.get("x-nomad-guard-signature"));
  return "error" in r ? json({ error: r.error }, r.status) : json(r);
}
