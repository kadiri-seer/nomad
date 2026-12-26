/**
 * Where Liquid sends a person back after they sign in to connect their account: Nomad swaps the one-use code for
 * their sign-in and returns them to their account page.
 */
import { agentEnv } from "@/lib/server/agent-api";
import { liquidAccounts } from "@/lib/server/liquid-account";
import { finishCode, signInBack, signInMatches } from "@/lib/server/sign-in-guard";

export const dynamic = "force-dynamic";

const back = (params: Record<string, string>) => signInBack("liquid", params);

export async function GET(req: Request) {
  const q = new URL(req.url).searchParams;
  const env = agentEnv();
  if (!env || process.env.AGENT_LIQUID === "off") return back({ liquid: "error", why: "off" });
  if (q.get("error")) return back({ liquid: "error", why: q.get("error") === "access_denied" ? "denied" : "failed" });
  const state = q.get("state") ?? "";
  const code = q.get("code") ?? "";
  if (!/^[\w-]{20,64}$/.test(state) || !code || code.length > 4000) return back({ liquid: "error", why: "incomplete" });
  // Only the browser that started this sign-in may finish it.
  if (!signInMatches(req, "liquid", state)) return back({ liquid: "error", why: "browser" });
  try {
    await liquidAccounts({ redis: env.redis, secret: env.secret }).finish(state, code);
    return back({ liquid: "connected" });
  } catch (e) {
    return back({ liquid: "error", why: finishCode("liquid", e) });
  }
}
