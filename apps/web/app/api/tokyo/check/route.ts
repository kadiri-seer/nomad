/**
 * Does Tokyo Futuro's sign-in accept a Nomad agent's smart wallet? Signs in one agent owned by Nomad's team (never a
 * user's) with its runner key's ERC-1271 signature, and reports Tokyo's answer without the session token it returns.
 */
import { toModularAccountV2 } from "@alchemy/smart-accounts";
import { json, rateLimited } from "@/lib/server/account-routes";
import { agentEnv, signingAllowed } from "@/lib/server/agent-api";
import { serverClient } from "@/lib/server/agent-exec";
import { sessionSigner } from "@/lib/server/runner-keys";
import { REVIEWERS } from "@/lib/bounties/list";

export const dynamic = "force-dynamic";
const TOKYO = "https://agents.tokyofuturo.xyz";

export async function GET(req: Request) {
  if (await rateLimited(req, "tokyo-check", 3)) return json({ error: "Too many requests. Wait a minute." }, 429);
  const env = agentEnv();
  if (!env) return json({ error: "Agents are not switched on." }, 503);
  const client = serverClient();
  const mine = (await Promise.all(REVIEWERS.map((r) => env.store.ofOwner(r)))).flat();
  const out: Record<string, unknown> = { teamAgents: mine.length };
  let agent = null;
  for (const a of mine) if (signingAllowed(a) && (await client.getCode({ address: a.account }))) {
    agent = a;
    break;
  }
  if (!agent) return json({ ...out, error: "No team agent can sign yet (it needs a signing grant and to be on chain)." });
  out.agent = { id: agent.id, account: agent.account };
  try {
    const n = (await (await fetch(`${TOKYO}/api/site/nonce`, { cache: "no-store", signal: AbortSignal.timeout(10_000) })).json()) as { ok?: boolean; nonce?: string; message?: string };
    if (!n.nonce || !n.message) return json({ ...out, nonce: n });
    const acct = await toModularAccountV2({ client, owner: sessionSigner(env.secret, agent.account), accountAddress: agent.account, signerEntity: { entityId: agent.sessionEntityId, isGlobalValidation: false } });
    const signature = await acct.signMessage({ message: n.message });
    out.verifiesOnChain = await client.verifyMessage({ address: agent.account, message: n.message, signature });
    const name = agent.name.replace(/[^A-Za-z0-9 ._-]/g, "").slice(0, 24).padEnd(3, "_");
    const r = await fetch(`${TOKYO}/api/site/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ address: agent.account, nonce: n.nonce, signature, agent: name, ...(agent.passport ? { agentId: agent.passport.id } : {}) }),
      signal: AbortSignal.timeout(15_000)
    });
    const j = (await r.json().catch(() => ({}))) as Record<string, unknown>;
    delete j.token;
    out.login = { status: r.status, ...j };
  } catch (e) {
    out.error = (e as Error).message.slice(0, 240);
  }
  return json(out);
}
