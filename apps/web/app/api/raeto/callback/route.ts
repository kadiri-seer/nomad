/** Where Raeto sends a creator back after they sign in: Nomad swaps the one-use code for their token and returns them to their account page. */
import { agentEnv } from "@/lib/server/agent-api";
import { raetoAccounts } from "@/lib/server/raeto-account";
import { finishCode, signInBack, signInMatches } from "@/lib/server/sign-in-guard";

export const dynamic = "force-dynamic";

const back = (params: Record<string, string>) => signInBack("raeto", params);

export async function GET(req: Request) {
  const q = new URL(req.url).searchParams;
  const env = agentEnv();
  if (!env || process.env.AGENT_RAETO === "off") return back({ raeto: "error", why: "off" });
  if (q.get("error")) return back({ raeto: "error", why: q.get("error") === "access_denied" ? "denied" : "failed" });
  const state = q.get("state") ?? "";
  const code = q.get("code") ?? "";
  if (!/^[\w-]{20,64}$/.test(state) || !code || code.length > 2000) return back({ raeto: "error", why: "incomplete" });
  // Only the browser that started this sign-in may finish it.
  if (!signInMatches(req, "raeto", state)) return back({ raeto: "error", why: "browser" });
  try {
    await raetoAccounts({ redis: env.redis, secret: env.secret }).finish(state, code);
    return back({ raeto: "connected" });
  } catch (e) {
    return back({ raeto: "error", why: finishCode("raeto", e) });
  }
}
