/**
 * Where Robinhood sends a person back after they sign in to connect their account: Nomad swaps the one-use code for
 * their sign-in and returns them to their account page.
 */
import { agentEnv } from "@/lib/server/agent-api";
import { robinhoodAccounts } from "@/lib/server/robinhood-account";
import { finishCode, signInBack, signInMatches } from "@/lib/server/sign-in-guard";

export const dynamic = "force-dynamic";

const back = (params: Record<string, string>) => signInBack("robinhood", params);

export async function GET(req: Request) {
  const q = new URL(req.url).searchParams;
  const env = agentEnv();
  if (!env || process.env.AGENT_ROBINHOOD === "off") return back({ robinhood: "error", why: "off" });
  const state = q.get("state") ?? "";
  const code = q.get("code") ?? "";
  if (q.get("error")) return back({ robinhood: "error", why: q.get("error") === "access_denied" ? "denied" : "failed" });
  if (!/^[\w-]{20,64}$/.test(state) || !code || code.length > 2000) return back({ robinhood: "error", why: "incomplete" });
  // Only the browser that started this sign-in may finish it.
  if (!signInMatches(req, "robinhood", state)) return back({ robinhood: "error", why: "browser" });
  try {
    const r = await robinhoodAccounts({ redis: env.redis, secret: env.secret }).finish(state, code);
    return back({ robinhood: r.agentic ? "connected" : "no-agentic" });
  } catch (e) {
    return back({ robinhood: "error", why: finishCode("robinhood", e) });
  }
}
