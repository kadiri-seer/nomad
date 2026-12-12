/**
 * A public check that the ERC-8004 registry on Robinhood Chain answers as Nomad expects: Nomad AI's id reads back,
 * and registering from a Nomad agent's wallet would succeed (simulated, nothing is sent).
 */
import { json, rateLimited } from "@/lib/server/account-routes";
import { agentEnv } from "@/lib/server/agent-api";
import { serverClient } from "@/lib/server/agent-exec";
import { IDENTITY_ABI, IDENTITY_REGISTRY, passportUrl } from "@/lib/erc8004/shared";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  if (await rateLimited(req, "passport-check", 10)) return json({ error: "Too many requests. Wait a minute." }, 429);
  const client = serverClient();
  const out: Record<string, unknown> = { registry: IDENTITY_REGISTRY };
  const err = (e: unknown) => `error: ${(e as Error).message.split("\n")[0].slice(0, 240)}`;
  out.code = await client.getCode({ address: IDENTITY_REGISTRY }).then((c) => (c ? c.length : 0), () => -1);
  out.nomadAiOwner = await client.readContract({ address: IDENTITY_REGISTRY, abi: IDENTITY_ABI, functionName: "ownerOf", args: [26287n] }).catch(err);
  out.nomadAiUri = await client.readContract({ address: IDENTITY_REGISTRY, abi: IDENTITY_ABI, functionName: "tokenURI", args: [26287n] }).then((u) => u.slice(0, 120), err);
  const from = new URL(req.url).searchParams.get("from") ?? "1";
  const agent = /^\d{1,30}$/.test(from) ? await agentEnv()?.store.get(from).catch(() => null) : null;
  if (agent) {
    out.simulatedFrom = agent.account;
    out.simulatedId = await client
      .simulateContract({ address: IDENTITY_REGISTRY, abi: IDENTITY_ABI, functionName: "register", args: [passportUrl(agent.id)], account: agent.account })
      .then((r) => r.result.toString(), err);
  }
  return json(out);
}
