/**
 * Where Public sends a person back after they log in to connect their brokerage account: Nomad swaps the one-use
 * code for their sign-in and returns them to their account page.
 */
import { agentEnv } from "@/lib/server/agent-api";
import { publicAccounts } from "@/lib/server/public-account";
import { finishCode, signInBack, signInMatches } from "@/lib/server/sign-in-guard";

export const dynamic = "force-dynamic";

const back = (params: Record<string, string>) => signInBack("public", params);

export async function GET(req: Request) {
  const q = new URL(req.url).searchParams;
  const env = agentEnv();
  if (!env || process.env.AGENT_PUBLIC === "off") return back({ public: "error", why: "off" });
  if (q.get("error")) return back({ public: "error", why: q.get("error") === "access_denied" ? "denied" : "failed" });
  const state = q.get("state") ?? "";
  const code = q.get("code") ?? "";
  if (!/^[\w-]{20,64}$/.test(state) || !code || code.length > 4000) return back({ public: "error", why: "incomplete" });
  // Only the browser that started this sign-in may finish it.
  if (!signInMatches(req, "public", state)) return back({ public: "error", why: "browser" });
  try {
    await publicAccounts({ redis: env.redis, secret: env.secret }).finish(state, code);
    return back({ public: "connected" });
  } catch (e) {
    return back({ public: "error", why: finishCode("public", e) });
  }
}
