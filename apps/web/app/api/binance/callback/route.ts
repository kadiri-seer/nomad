/**
 * Where Binance sends a person back after they sign in to connect their Agentic sub-account: Nomad swaps the one-use
 * code for their sign-in (from Stockholm, since Binance refuses US servers) and returns them to their account page.
 */
import { agentEnv } from "@/lib/server/agent-api";
import { binanceAccounts } from "@/lib/server/binance-account";
import { finishCode, signInBack, signInMatches } from "@/lib/server/sign-in-guard";

export const dynamic = "force-dynamic";
export const preferredRegion = "arn1";

const back = (params: Record<string, string>) => signInBack("binance", params);

export async function GET(req: Request) {
  const q = new URL(req.url).searchParams;
  const env = agentEnv();
  if (!env || process.env.AGENT_BINANCE === "off") return back({ binance: "error", why: "off" });
  if (q.get("error")) return back({ binance: "error", why: q.get("error") === "access_denied" ? "denied" : "failed" });
  const state = q.get("state") ?? "";
  const code = q.get("code") ?? "";
  if (!/^[\w-]{20,64}$/.test(state) || !code || code.length > 4000) return back({ binance: "error", why: "incomplete" });
  // Only the browser that started this sign-in may finish it.
  if (!signInMatches(req, "binance", state)) return back({ binance: "error", why: "browser" });
  try {
    await binanceAccounts({ redis: env.redis, secret: env.secret }).finish(state, code);
    return back({ binance: "connected" });
  } catch (e) {
    return back({ binance: "error", why: finishCode("binance", e) });
  }
}
