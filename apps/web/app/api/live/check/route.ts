/**
 * Nomad's guardrails as a check any agent can call before it acts: POST {policy, action} and get back whether the
 * action fits the policy, which rules were checked and why it doesn't. Nothing is signed, sent or kept.
 */
import { CORS } from "@/lib/server/oauth";
import { rateLimited } from "@/lib/server/account-routes";
import { checkAction, parseCheck } from "@/lib/live/shared";

export const dynamic = "force-dynamic";

export function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS });
}

export async function POST(req: Request) {
  if (await rateLimited(req, "live-check", 120)) return Response.json({ error: "Too many requests. Wait a minute." }, { status: 429, headers: CORS });
  const b = await req.json().catch(() => null);
  const p = parseCheck(b);
  if ("error" in p) return Response.json({ error: p.error }, { status: 400, headers: CORS });
  return Response.json(checkAction(p.policy, p.action), { headers: CORS });
}
