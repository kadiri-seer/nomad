/**
 * Where Binance sends a person back after they sign in to connect their Agentic sub-account: Nomad swaps the one-use
 * code for their sign-in (from Stockholm, since Binance refuses US servers) and returns them to their account page.
 */
import { agentEnv } from "@/lib/server/agent-api";
import { binanceAccounts } from "@/lib/server/binance-account";
import { WEBSITE } from "@/lib/site";

export const dynamic = "force-dynamic";
export const preferredRegion = "arn1";

const back = (params: Record<string, string>) => {
  const u = new URL("/account", process.env.NOMAD_SITE_URL?.trim() || WEBSITE);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  u.hash = "binance";
  return Response.redirect(u.toString(), 303);
};

export async function GET(req: Request) {
  const q = new URL(req.url).searchParams;
  const env = agentEnv();
  if (!env || process.env.AGENT_BINANCE === "off") return back({ binance: "error", why: "Binance isn't switched on here yet." });
  if (q.get("error")) return back({ binance: "error", why: q.get("error") === "access_denied" ? "You didn't allow Nomad on Binance." : `Binance said: ${q.get("error_description") ?? q.get("error")}`.slice(0, 200) });
  const state = q.get("state") ?? "";
  const code = q.get("code") ?? "";
  if (!/^[\w-]{20,64}$/.test(state) || !code || code.length > 4000) return back({ binance: "error", why: "That sign-in link was not complete. Start again." });
  try {
    await binanceAccounts({ redis: env.redis, secret: env.secret }).finish(state, code);
    return back({ binance: "connected" });
  } catch (e) {
    return back({ binance: "error", why: (e as Error).message.slice(0, 200) });
  }
}
