/**
 * The terminal link (lib/server/terminal.ts): `nomad logs`, `nomad deploy --update` and `nomad handoff --to cloud`
 * call this with the terminal's secret as a bearer token. Not linked yet answers `linked: false`.
 */
import { json, rateLimited } from "@/lib/server/account-routes";
import { agentEnv } from "@/lib/server/agent-api";
import { terminalInstructions, terminalLinks, terminalStatus, terminalTask, TerminalError } from "@/lib/server/terminal";
import { veninCheck } from "@/lib/server/venin-check";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  if (await rateLimited(req, "agent-terminal", 30)) return json({ error: "Too many requests. Wait a minute." }, 429);
  const env = agentEnv();
  if (!env) return json({ error: "Agents are not switched on on this site yet." }, 503);
  const secret = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
  let b: { action?: string; instructions?: unknown; task?: unknown; runs?: unknown };
  try {
    b = await req.json();
  } catch {
    return json({ error: "Not JSON." }, 400);
  }
  const a = await terminalLinks(env.redis, env.store).agentFor(secret);
  if (!a) return json({ linked: false, note: "No agent is linked to this terminal. Finish creating it on your account page (with Link this terminal on), or it was unlinked there." });
  const venin = async (path: string, text: string) => (await veninCheck(path, text)).planted;
  try {
    if (b.action === "status") return json(await terminalStatus(env.store, a, Number(b.runs) || 10));
    if (b.action === "instructions") return json(await terminalInstructions(env.store, a, b.instructions, venin));
    if (b.action === "task") return json(await terminalTask(env.store, a, b.task, venin));
    return json({ error: "Unknown action." }, 400);
  } catch (e) {
    if (e instanceof TerminalError) return json({ error: e.message }, e.status);
    return json({ error: "Something went wrong. Nothing was changed. Try again." }, 502);
  }
}
