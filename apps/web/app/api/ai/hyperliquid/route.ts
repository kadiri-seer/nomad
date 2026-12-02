/**
 * Nomad AI on Hyperliquid, in public: its account's address (send USDC there, on Hyperliquid, to fund it), what the
 * account holds, its open positions and its latest moves. Read-only.
 */
import { json, rateLimited } from "@/lib/server/account-routes";
import { agentEnv } from "@/lib/server/agent-api";
import { hlAccountUrl, hlApi } from "@/lib/server/hyperliquid";
import { NOMAD_AI_HL, nomadAiHlAddress, nomadAiHlMoves, nomadAiHlState } from "@/lib/server/nomad-ai-hl";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  if (await rateLimited(req, "ai-hyperliquid", 60)) return json({ error: "Too many requests. Wait a minute." }, 429);
  const env = agentEnv();
  if (!env) return json({ ready: false });
  const address = nomadAiHlAddress(env.secret);
  const [state, moves, account] = await Promise.all([
    nomadAiHlState(env.store),
    nomadAiHlMoves(env.store),
    hlApi()
      .then((api) => api.state(address))
      .catch(() => null)
  ]);
  return json({
    ready: true,
    address,
    explorer: hlAccountUrl(address),
    fund: "Send USDC to this address on Hyperliquid (Send, USDC Perps).",
    accountValueUsd: account?.accountValue ?? null,
    freeMarginUsd: account?.withdrawable ?? null,
    positions: (account?.positions ?? []).filter((p) => p.size !== 0).map((p) => ({ coin: p.coin, side: p.size > 0 ? "long" : "short", size: Math.abs(p.size), entryPrice: p.entryPx, unrealizedPnlUsd: p.unrealizedPnl, leverage: p.leverage })),
    rules: { marginUsdPerTrade: Number(NOMAD_AI_HL.marginUsd), maxLeverage: 3, maxOpen: NOMAD_AI_HL.maxOpen, tradesPerDay: NOMAD_AI_HL.tradesPerDay },
    fundedAt: state.fundedAt ? new Date(state.fundedAt).toISOString() : null,
    nextRunAt: state.nextAt ? new Date(state.nextAt).toISOString() : null,
    moves: moves.slice(0, 20).map((m) => ({ at: new Date(m.at).toISOString(), text: m.text, trade: !!m.trade }))
  });
}
