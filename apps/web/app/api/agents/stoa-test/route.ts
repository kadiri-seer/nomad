/**
 * One live test of buying a Stoa agent service, started by hand from this repository's "Stoa test buy" workflow (its
 * OpenID Connect token proves it). It buys one call of Stoa's own example service, at most 0.01 USDG, from Nomad's
 * payment wallet, at most once a day, and answers with the payment and the service's answer.
 */
import { json } from "@/lib/server/account-routes";
import { agentEnv, runnerDeps } from "@/lib/server/agent-api";
import { verifyGithubToken } from "@/lib/server/github-oidc";
import { NOMAD } from "@/lib/accounts/chain";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

const EXAMPLE = "ed1bd215";
const MAX_UNITS = 10_000n;

export async function POST(req: Request) {
  const token = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  try {
    const c = await verifyGithubToken(token, { audience: "nomad-stoa-test" });
    if (c.event_name !== "workflow_dispatch") throw new Error("not started by hand");
  } catch {
    return json({ error: "Not the test workflow." }, 401);
  }
  const env = agentEnv();
  const st = env ? runnerDeps(env).stoa : null;
  if (!env || !st) return json({ error: "Stoa services are not switched on." }, 503);
  if ((await env.store.count(`stoa-test:${new Date().toISOString().slice(0, 10)}`, 2 * 86400)) > 1) return json({ error: "Already tested today." }, 429);
  const service = (await st.list()).find((s) => s.id === EXAMPLE);
  if (!service) return json({ error: "Stoa's example service is not listed." }, 404);
  const r = await st.buy(service, MAX_UNITS, { query: { token: NOMAD } });
  return json(r.status === "done" ? { status: r.status, tx: r.tx, paidUsdg: Number(r.paid) / 1e6, gasWei: r.gasWei.toString(), answer: r.output.slice(0, 2000) } : { ...r, gasWei: r.gasWei?.toString() ?? null });
}
