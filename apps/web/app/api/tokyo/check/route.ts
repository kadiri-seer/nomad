/**
 * Does Tokyo Futuro's sign-in accept a Nomad agent's smart wallet? Signs in one agent owned by Nomad's team (never a
 * user's) with its runner key's ERC-1271 signature, and reports Tokyo's answer without the session token it returns.
 */
import { toModularAccountV2 } from "@alchemy/smart-accounts";
import { json, rateLimited } from "@/lib/server/account-routes";
import { agentEnv, signingAllowed } from "@/lib/server/agent-api";
import { serverClient } from "@/lib/server/agent-exec";
import { idlexPayer, sessionSigner } from "@/lib/server/runner-keys";
import { createWalletClient, http } from "viem";
import { robinhood } from "@/lib/accounts/client";
import { PUBLIC_RPC } from "@/lib/accounts/chain";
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
  let agent: (typeof mine)[number] | null = null;
  for (const a of mine) if (signingAllowed(a) && (await client.getCode({ address: a.account }))) {
    agent = a;
    break;
  }
  // With no team agent able to sign: a throwaway smart wallet of the same kind, owned by a key only Nomad's server
  // holds and never deployed, so its signature is wrapped as ERC-6492 (the case of a brand-new agent).
  const throwaway = !agent;
  out.agent = agent ? { id: agent.id, account: agent.account } : { throwaway: true };
  try {
    const n = (await (await fetch(`${TOKYO}/api/site/nonce`, { cache: "no-store", signal: AbortSignal.timeout(10_000) })).json()) as { ok?: boolean; nonce?: string; message?: string };
    if (!n.nonce || !n.message) return json({ ...out, nonce: n });
    const acct = agent
      ? await toModularAccountV2({ client, owner: sessionSigner(env.secret, agent.account), accountAddress: agent.account, signerEntity: { entityId: agent.sessionEntityId, isGlobalValidation: false } })
      : await toModularAccountV2({ client, owner: sessionSigner(env.secret, "0x000000000000000000000000000000000000dEaD"), salt: 77n });
    if (throwaway) {
      // ?deploy=1: put the throwaway wallet on chain first (Nomad's payment wallet pays the small gas), so its
      // signature is a plain ERC-1271 one, as an agent's wallet is once it has made any move.
      let deployed = !!(await client.getCode({ address: acct.address }));
      if (!deployed && new URL(req.url).searchParams.get("deploy") === "1") {
        const { factory, factoryData } = await acct.getFactoryArgs();
        if (factory && factoryData) {
          const payer = idlexPayer(env.secret);
          const wallet = createWalletClient({ account: payer, chain: robinhood, transport: http(PUBLIC_RPC) });
          const hash = await wallet.sendTransaction({ to: factory, data: factoryData });
          await client.waitForTransactionReceipt({ hash, timeout: 60_000 });
          deployed = !!(await client.getCode({ address: acct.address }));
          out.deployTx = hash;
        }
      }
      out.agent = { throwaway: true, account: acct.address, deployed };
    }
    const signature = await acct.signMessage({ message: n.message });
    const address = agent?.account ?? acct.address;
    out.verifiesOnChain = await client.verifyMessage({ address, message: n.message, signature }).catch((e) => `error: ${(e as Error).message.slice(0, 120)}`);
    const name = agent ? agent.name.replace(/[^A-Za-z0-9 ._-]/g, "").slice(0, 24).padEnd(3, "_") : "nomad-wallet-check";
    const r = await fetch(`${TOKYO}/api/site/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ address, nonce: n.nonce, signature, agent: name, ...(agent?.passport ? { agentId: agent.passport.id } : {}) }),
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
