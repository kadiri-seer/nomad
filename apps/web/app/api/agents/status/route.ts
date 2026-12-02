/**
 * Whether agents can run on this deployment, which AI answers them (and whether it answered a test question, checked
 * at most once an hour), and the wallet that pays Idlex.
 */
import { json } from "@/lib/server/account-routes";
import { agentEnv } from "@/lib/server/agent-api";
import { gemini } from "@/lib/server/gemini";
import { idlexPayer } from "@/lib/server/runner-keys";
import { privyKeysReady } from "@/lib/server/privy-auth";
import { agentHealth, oddsCheck, researchCheck, zeroluxCheck } from "@/lib/server/agent-health";
import { zerolux, ZEROLUX_FACTORIES, ZEROLUX_FACTORY_ABI } from "@/lib/server/zerolux";
import { stoaServices } from "@/lib/server/stoa-services";
import { bundlerMinTip, serverClient } from "@/lib/server/agent-exec";
import { PAYMASTER } from "@/lib/accounts/chain";
import { erc20Abi, formatEther } from "viem";
import { USDG } from "@/lib/accounts/chain";
import { buildCandidates } from "@/lib/server/runner";
import { stoa } from "@/lib/server/stoa";
import { rushrSafety } from "@/lib/server/rushr";
import { toolKit } from "@/lib/server/agent-tools";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

export async function GET(req: Request) {
  // ?check=1: the live check of everything agents depend on (cached for ten minutes).
  const check = new URL(req.url).searchParams.get("check");
  if (check === "odds") {
    const env = agentEnv();
    if (!env) return json({ ready: false });
    // The same candidates the runner uses (with Rushr's verdicts), so this never caches a list without them.
    const candidates = await buildCandidates(stoa(), env.store, (a) => rushrSafety(a)).catch(() => []);
    const token = (candidates.find((c) => c.passes) ?? candidates[0])?.address ?? null;
    return json(await oddsCheck(env.store, token));
  }
  if (check === "zerolux") {
    // Whether hosted agents can hire on Zero Lux, without asking for a run or signing anything.
    const env = agentEnv();
    if (!env) return json({ ready: false });
    const payer = idlexPayer(env.secret);
    const client = serverClient();
    const isAgentWallet = (factory: `0x${string}`, wallet: `0x${string}`) => client.readContract({ address: factory, abi: ZEROLUX_FACTORY_ABI, functionName: "isAgentWallet", args: [wallet] });
    const zl = zerolux(payer, { isAgentWallet });
    return json(
      await zeroluxCheck(env.store, {
        enabled: process.env.AGENT_ZEROLUX !== "off",
        payer: payer.address,
        agents: () => zl.agents(),
        factories: () => zl.factories(),
        pinned: ZEROLUX_FACTORIES,
        isAgentWallet,
        payerUsdg: () => client.readContract({ address: USDG, abi: erc20Abi, functionName: "balanceOf", args: [payer.address] })
      })
    );
  }
  if (check === "stoa") {
    // Whether hosted agents can buy Stoa services: everything up to signing, without signing or paying.
    const env = agentEnv();
    if (!env) return json({ ready: false });
    const hit = await env.store.cacheGet<unknown>("stoa-services-check");
    if (hit) return json(hit);
    const client = serverClient();
    const payer = idlexPayer(env.secret);
    const st = stoaServices(payer, { gasBalance: () => client.getBalance({ address: payer.address }), submit: async () => Promise.reject(new Error("The check never pays.")) });
    const r = await st.preflight().then((x) => ({ ok: !!x.checked?.requestMatches && x.enoughGas, ...x })).catch((e) => ({ ok: false, detail: (e as Error).message.slice(0, 160) }));
    await env.store.cacheSet("stoa-services-check", r, 600);
    return json(r);
  }
  if (check === "github") {
    // Whether bounty repo checks run with GITHUB_TOKEN: GitHub's own count of what is left this hour (asking it is
    // free). The token itself is never sent back.
    const token = process.env.GITHUB_TOKEN?.trim();
    const r = await fetch("https://api.github.com/rate_limit", {
      headers: { accept: "application/vnd.github+json", "user-agent": "nomad-bounty-check", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      signal: AbortSignal.timeout(10_000),
      cache: "no-store"
    }).catch(() => null);
    const core = r?.ok ? ((await r.json()) as { resources?: { core?: { limit?: number; remaining?: number } } }).resources?.core : null;
    return json({ tokenSet: !!token, tokenWorks: !!token && !!r?.ok && (core?.limit ?? 0) > 60, limit: core?.limit ?? null, remaining: core?.remaining ?? null, ...(r && !r.ok ? { status: r.status } : {}) });
  }
  if (check === "gas") {
    // Whether agents can send operations: the gas paymaster's deposit with the EntryPoint, the bundler's minimum
    // tip and the chain's base fee. Public numbers only; the bundler's address (it holds a key) is never shown.
    const env = agentEnv();
    if (!env) return json({ ready: false });
    const client = serverClient();
    const ENTRY_POINT = "0x0000000071727De22E5E9d8BAf0edAc6f37da032" as const;
    const abi = [{ type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ name: "a", type: "address" }], outputs: [{ type: "uint256" }] }] as const;
    const [deposit, tip, block] = await Promise.all([
      PAYMASTER ? client.readContract({ address: ENTRY_POINT, abi, functionName: "balanceOf", args: [PAYMASTER as `0x${string}`] }).catch(() => null) : null,
      bundlerMinTip(env.bundlerUrl).catch(() => null),
      client.getBlock().catch(() => null)
    ]);
    return json({
      paymaster: PAYMASTER || null,
      depositEth: deposit === null ? null : formatEther(deposit),
      bundlerMinTipWei: tip === null ? null : tip.toString(),
      baseFeeWei: block?.baseFeePerGas?.toString() ?? null
    });
  }
  if (check === "research") {
    const env = agentEnv();
    if (!env) return json({ ready: false });
    return json(await researchCheck(env.store, () => toolKit({ cache: env.store })));
  }
  if (check === "1") {
    const env = agentEnv();
    if (!env) return json({ ready: false });
    return json(await agentHealth(env.store));
  }
  const env = agentEnv();
  const key = process.env.GEMINI_API_KEY?.trim();
  let probe: { ok: boolean; model?: string; detail: string } | null = null;
  if (env && key) {
    probe = await env.store.cacheGet<typeof probe>("gemini-probe");
    if (!probe) {
      probe = await gemini(key, { model: process.env.GEMINI_MODEL?.trim() })
        .probe()
        .catch((e) => ({ ok: false, detail: String((e as Error).message).slice(0, 120) }));
      await env.store.cacheSet("gemini-probe", probe, probe.ok ? 3600 : 120);
    }
  }
  return json({ ready: !!env, ai: key ? "gemini" : "idlex", aiAnswering: probe?.ok ?? null, aiModel: probe?.model ?? null, aiDetail: probe?.detail ?? null, idlexPayer: env ? idlexPayer(env.secret).address : null, signInCheck: await privyKeysReady().catch(() => false), oddsEngine: !!process.env.ODDSENGINE_API_KEY?.trim(), zerolux: process.env.AGENT_ZEROLUX !== "off" });
}
