/**
 * Where Robinhood sends a person back after they sign in to connect their account: Nomad swaps the one-use code for
 * their sign-in and returns them to their account page.
 */
import { agentEnv } from "@/lib/server/agent-api";
import { robinhoodAccounts } from "@/lib/server/robinhood-account";
import { WEBSITE } from "@/lib/site";

export const dynamic = "force-dynamic";

const back = (params: Record<string, string>) => {
  const u = new URL("/account", process.env.NOMAD_SITE_URL?.trim() || WEBSITE);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  u.hash = "robinhood";
  return Response.redirect(u.toString(), 303);
};

export async function GET(req: Request) {
  const q = new URL(req.url).searchParams;
  const env = agentEnv();
  if (!env || process.env.AGENT_ROBINHOOD === "off") return back({ robinhood: "error", why: "Robinhood isn't switched on here yet." });
  const state = q.get("state") ?? "";
  const code = q.get("code") ?? "";
  if (q.get("error")) return back({ robinhood: "error", why: q.get("error") === "access_denied" ? "You didn't allow Nomad in Robinhood." : `Robinhood said: ${q.get("error_description") ?? q.get("error")}`.slice(0, 200) });
  if (!/^[\w-]{20,64}$/.test(state) || !code || code.length > 2000) return back({ robinhood: "error", why: "That sign-in link was not complete. Start again." });
  try {
    const r = await robinhoodAccounts({ redis: env.redis, secret: env.secret }).finish(state, code);
    return back({ robinhood: r.agentic ? "connected" : "no-agentic" });
  } catch (e) {
    return back({ robinhood: "error", why: (e as Error).message.slice(0, 200) });
  }
}
