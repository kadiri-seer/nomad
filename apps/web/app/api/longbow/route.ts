/**
 * Longbow as Nomad sees it, public: its MCP server's tools (which ones agents may use, read-only) and its vaults.
 * Kept ten minutes, so this asks Longbow rarely.
 */
import { json, rateLimited } from "@/lib/server/account-routes";
import { agentEnv } from "@/lib/server/agent-api";
import { longbowClient, readsOnly } from "@/lib/server/longbow";
import { longbowVault } from "@/lib/server/longbow-vault";
import { LONGBOW_USDG_VAULT } from "@/lib/longbow/shared";
import { USDG } from "@/lib/accounts/chain";
import { serverClient } from "@/lib/server/agent-exec";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  if (await rateLimited(req, "longbow", 30)) return json({ error: "Too many requests. Wait a minute." }, 429);
  const env = agentEnv();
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
