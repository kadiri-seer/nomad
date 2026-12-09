/**
 * Longbow as Nomad sees it, public: its MCP server's tools (which ones agents may use, read-only) and its vaults.
 * Kept ten minutes, so this asks Longbow rarely.
 */
import { json, rateLimited } from "@/lib/server/account-routes";
import { agentEnv } from "@/lib/server/agent-api";
import { longbowClient, readsOnly } from "@/lib/server/longbow";
import { longbowVault } from "@/lib/server/longbow-vault";
import { LONGBOW_USDG_VAULT, MORPHO, MORPHO_ABI } from "@/lib/longbow/shared";
import { USDG } from "@/lib/accounts/chain";
import { serverClient } from "@/lib/server/agent-exec";
import { longbowLoans } from "@/lib/server/longbow-loans";
import { longbowMarket } from "@/lib/server/agent-api";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  if (await rateLimited(req, "longbow", 30)) return json({ error: "Too many requests. Wait a minute." }, 429);
  const env = agentEnv();
  // Whether agents may borrow in one market: Longbow's description checked against Morpho Blue on chain (public data).
  const verify = new URL(req.url).searchParams.get("verify");
  if (verify !== null) {
    if (!/^[A-Za-z0-9.]{1,12}$/.test(verify)) return json({ error: "verify is a symbol, like NVDA." }, 400);
    const key = `longbow:verify:${verify.toUpperCase()}`;
    const kept = env ? await env.store.cacheGet<unknown>(key).catch(() => null) : null;
    if (kept) return json(kept);
    try {
      const m = await longbowMarket(verify);
      if (!m?.collateralAddress) return json({ symbol: verify, ok: false, why: "Longbow has no such market." });
      const loans = longbowLoans({ client: serverClient() as never, usdg: USDG, market: async () => m });
      const r = await loans.market(verify, m.collateralAddress as `0x${string}`);
      const out = r.ok
        ? { symbol: verify, ok: true, marketId: r.rec.marketId, lltv: Number(r.rec.params.lltv) / 1e18, oracle: r.rec.params.oracle, collateral: r.rec.collateral, collateralDecimals: r.rec.collateralDecimals, availableUsdg: Number(r.available) / 1e6, oraclePriceUsdg: Number(((await loans.oraclePrice(r.rec.params.oracle)) * 10n ** BigInt(r.rec.collateralDecimals)) / 10n ** 30n) / 1e12 }
        : {
            symbol: verify,
            ok: false,
            why: r.why,
            // What Longbow reports and what Morpho Blue holds for that market id, side by side (public data).
            longbow: { marketId: m.marketId, oracle: m.oracle, loanAddress: m.loanAddress, collateralAddress: m.collateralAddress },
            morpho: await serverClient()
              .readContract({ address: MORPHO, abi: MORPHO_ABI, functionName: "idToMarketParams", args: [m.marketId as `0x${string}`] })
              .then((p) => (p as readonly unknown[]).map(String), (e) => `error: ${(e as Error).message.slice(0, 200)}`),
            morphoCode: await serverClient().getCode({ address: MORPHO }).then((c) => (c ? c.length : 0), () => -1)
          };
      if (env) await env.store.cacheSet(key, out, 600).catch(() => undefined);
      return json(out);
    } catch (e) {
      return json({ symbol: verify, ok: false, error: (e as Error).message.slice(0, 200) }, 502);
    }
  }
  // One market, as Longbow's server describes it (public data), kept ten minutes.
  const symbol = new URL(req.url).searchParams.get("market");
  if (symbol !== null) {
    if (!/^[A-Za-z0-9.]{1,12}$/.test(symbol)) return json({ error: "market is a symbol, like NVDA." }, 400);
    const key = `longbow:market:${symbol.toUpperCase()}`;
    const keptMarket = env ? await env.store.cacheGet<unknown>(key).catch(() => null) : null;
    if (keptMarket) return json(keptMarket);
    try {
      const c = longbowClient();
      const [market, list] = await Promise.all([c.call("get_market", { symbol }), c.call("list_markets", {}).catch(() => "")]);
      const out = { market: market.slice(0, 6000), listSample: list.slice(0, 3000) };
      if (env) await env.store.cacheSet(key, out, 600).catch(() => undefined);
      return json(out);
    } catch (e) {
      return json({ error: (e as Error).message.slice(0, 200) }, 502);
    }
  }
  const kept = env ? await env.store.cacheGet<unknown>("longbow:status2").catch(() => null) : null;
  if (kept) return json(kept);
  try {
    const c = longbowClient();
    const tools = await c.listTools();
    const vaultTool = tools.find((t) => /vault/i.test(t.name) && readsOnly(t));
    const vaults = vaultTool ? await c.call(vaultTool.name, {}).catch((e) => `error: ${(e as Error).message}`) : null;
    // The vault agents keep idle cash in: fixed in Nomad, and it must hold USDG on chain.
    const vaultHoldsUsdg = await longbowVault(serverClient() as never, USDG).checked().catch(() => false);
    const out = {
      reachable: true,
      idleCashVault: { address: LONGBOW_USDG_VAULT, holdsUsdg: vaultHoldsUsdg },
      tools: tools.map((t) => ({ name: t.name, agents: readsOnly(t), readOnlyHint: t.annotations?.readOnlyHint ?? null, about: (t.description ?? "").replace(/\s+/g, " ").slice(0, 160), params: Object.keys(((t.inputSchema as { properties?: object })?.properties ?? {}) as object) })),
      vaultTool: vaultTool?.name ?? null,
      vaults: typeof vaults === "string" ? vaults.slice(0, 6000) : null
    };
    if (env) await env.store.cacheSet("longbow:status2", out, 600).catch(() => undefined);
    return json(out);
  } catch (e) {
    return json({ reachable: false, error: (e as Error).message.slice(0, 200) }, 502);
  }
}
