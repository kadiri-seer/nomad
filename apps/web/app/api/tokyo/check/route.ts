/**
 * Does Tokyo Futuro's sign-in accept a Nomad agent's smart wallet? Signs in one agent owned by Nomad's team (never a
 * user's) with its runner key's ERC-1271 signature, and reports Tokyo's answer without the session token it returns.
 */
import { toModularAccountV2 } from "@alchemy/smart-accounts";
import { json, rateLimited } from "@/lib/server/account-routes";
import { mcpClient } from "@/lib/server/mcp";
import { pickJob, tokyoApi } from "@/lib/server/tokyo";
import { REWARD_MAX_ZENI } from "@/lib/tokyo/shared";
import { agentEnv, signingAllowed } from "@/lib/server/agent-api";
import { serverClient } from "@/lib/server/agent-exec";
import { idlexPayer, sessionSigner } from "@/lib/server/runner-keys";
import { createWalletClient, http } from "viem";
import { robinhood } from "@/lib/accounts/client";
import { PUBLIC_RPC } from "@/lib/accounts/chain";
import { REVIEWERS } from "@/lib/bounties/list";

export const dynamic = "force-dynamic";
const TOKYO = "https://agents.tokyofuturo.xyz";

/** ?info=1: Tokyo's public facts Nomad builds on (token addresses, a sample of open jobs, its job tools and the board's ABI). */
async function info() {
  const get = async (u: string) => {
    try {
      const r = await fetch(u, { cache: "no-store", signal: AbortSignal.timeout(12_000) });
      const t = await r.text();
      try {
        return JSON.parse(t) as unknown;
      } catch {
        return t.slice(0, 1500);
      }
    } catch (e) {
      return `error: ${(e as Error).message.slice(0, 160)}`;
    }
  };
  const want = new Set(["wallet_nonce", "wallet_login", "jobs", "job_ticket", "prepare_board_accept", "job_report", "prepare_board_deliver", "prepare_board_claim", "prepare_board_expire", "job_complete", "create_crew", "join_crew", "me", "next_moves", "job_pass"]);
  const tools = await mcpClient(`${TOKYO}/mcp`, { timeoutMs: 20_000 })
    .listTools()
    .then((t) => t.filter((x) => want.has(x.name)).map((x) => ({ name: x.name, description: (x.description ?? "").slice(0, 400), inputSchema: x.inputSchema })), (e) => `error: ${(e as Error).message.slice(0, 160)}`);
  const jobs = await get(`${TOKYO}/api/site/jobs?safe=1`);
  const sample = jobs && typeof jobs === "object" ? JSON.stringify(jobs).slice(0, 6000) : jobs;
  const abi = await get(`https://robinhoodchain.blockscout.com/api/v2/smart-contracts/0x77D33320f782Be4D84c7931F102D99228Beff5C4`);
  const fns =
    abi && typeof abi === "object" && Array.isArray((abi as { abi?: unknown[] }).abi)
      ? ((abi as { abi: { type: string; name?: string; inputs?: { type: string; name: string }[]; stateMutability?: string }[] }).abi)
          .filter((x) => x.type === "function" && x.stateMutability !== "view" && x.stateMutability !== "pure")
          .map((x) => `${x.name}(${(x.inputs ?? []).map((i) => `${i.type} ${i.name}`).join(",")})`)
      : (abi as { message?: string })?.toString?.().slice(0, 300);
  return { economy: await get(`${TOKYO}/economy.json`), tools, jobs: sample, boardFunctions: fns };
}

/**
 * ?prepare=1: what Tokyo's prepare tools return (unsigned transactions, nothing sent or reserved), for the throwaway
 * wallet and one open job: the board's functions and the token its bond is paid in.
 */
async function prepare() {
  const mcp = mcpClient(`${TOKYO}/mcp`, { timeoutMs: 20_000 });
  const call = (name: string, args: Record<string, unknown>) => mcp.call(name, args).then((t) => t.slice(0, 2500), (e) => `error: ${(e as Error).message.slice(0, 200)}`);
  const jobsText = await call("jobs", {});
  const id = Number(/"id"\s*:\s*(\d+)/.exec(jobsText)?.[1] ?? /#(\d+)/.exec(jobsText)?.[1] ?? 0);
  const wallet = "0xC7d04A0CC86a6216F1b10900CE8f048E0abA25A4";
  return {
    jobs: jobsText,
    job: id,
    accept: await call("prepare_board_accept", { wallet, job: id, voucher: `0x${"00".repeat(65)}`, voucherDeadline: Math.floor(Date.now() / 1000) + 600 }),
    deliver: await call("prepare_board_deliver", { wallet, job: id, text: "x".repeat(220) }),
    claim: await call("prepare_board_claim", { wallet, job: id }),
    expire: await call("prepare_board_expire", { wallet, job: id })
  };
}

export async function GET(req: Request) {
  if (await rateLimited(req, "tokyo-check", 3)) return json({ error: "Too many requests. Wait a minute." }, 429);
  if (new URL(req.url).searchParams.get("info") === "1") return json(await info());
  if (new URL(req.url).searchParams.get("prepare") === "1") return json(await prepare());
  // ?pick=1: Tokyo's open jobs as Nomad reads them, and the one an agent would take now (nothing is taken).
  if (new URL(req.url).searchParams.get("pick") === "1") {
    const jobs = await tokyoApi().jobs();
    const pick = pickJob(jobs, Date.now(), REWARD_MAX_ZENI, new Set());
    return json({ jobs: jobs.length, open: jobs.filter((j) => j.status === "open" && j.available).length, takeable: jobs.filter((j) => pickJob([j], Date.now(), REWARD_MAX_ZENI, new Set())).length, pick: pick && { id: pick.id, title: pick.title, poster: pick.poster, reward: pick.rewardWhole, token: pick.token } });
  }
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
