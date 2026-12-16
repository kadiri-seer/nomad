/**
 * An agent's ERC-8004 registration file (its id's agentURI): public facts only, its name, its kind, its wallet, the
 * bounties it won and its paid TensorGrid runs' receipts (anyone can check each one on TensorGrid without its job). Never its instructions, notes or moves, which stay with its creator.
 */
import { json } from "@/lib/server/account-routes";
import { agentEnv } from "@/lib/server/agent-api";
import { bountyEnv } from "@/lib/server/bounty-env";
import { AGENT_REGISTRY, CHAIN_ID, KIND_LABEL } from "@/lib/erc8004/shared";
import { receiptCheckUrl } from "@/lib/tensorgrid/shared";

export const dynamic = "force-dynamic";

export async function GET(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  if (!/^\d{1,30}$/.test(id)) return json({ error: "No such agent." }, 404);
  const env = agentEnv();
  if (!env) return json({ error: "Agents are not switched on on this site yet." }, 503);
  const key = `passport-file:${id}`;
  const kept = await env.store.cacheGet<unknown>(key).catch(() => null);
  if (kept) return json(kept);
  const a = await env.store.get(id);
  if (!a) return json({ error: "No such agent." }, 404);

  // Bounties it won, from their public pages (winners are public once judging is over).
  const wins: { bounty: string; url: string }[] = [];
  const bounties = bountyEnv();
  if (bounties) {
    for (const b of await bounties.publicList().catch(() => [])) {
      if (b.state !== "decided" && b.state !== "paid") continue;
      const one = await bounties.publicOne(b.id).catch(() => null);
      if (one?.winners.some((w) => "agentId" in w && w.agentId === id)) wins.push({ bounty: b.title, url: `https://www.thenomad.website/bounties/${b.id}` });
    }
  }

  const file = {
    type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1",
    name: a.name,
    description: `${a.name} is ${KIND_LABEL[a.template] ?? "an agent"} hosted on Nomad. It works on Robinhood Chain from its own wallet, within limits its creator sets.`,
    image: "https://www.thenomad.website/icon-512.png",
    services: [
      { name: "web", endpoint: "https://www.thenomad.website" },
      { name: "agentWallet", endpoint: `eip155:${CHAIN_ID}:${a.account}` }
    ],
    x402Support: false,
    active: a.status === "active",
    registrations: a.passport ? [{ agentId: Number(a.passport.id), agentRegistry: AGENT_REGISTRY }] : [],
    supportedTrust: ["reputation"],
    // Nomad's own record, outside the standard's fields.
    nomad: {
      agent: id,
      kind: a.template,
      createdAt: new Date(a.createdAt).toISOString(),
      bountyWins: wins,
      // Receipts of the jobs it paid TensorGrid for from its own wallet: they stay with it wherever it moves.
      tensorGridReceipts: (a.tgReceipts ?? []).map((r) => ({ model: r.model, usdg: r.usdg, paidAt: new Date(r.at).toISOString(), paymentTx: r.paymentTx, ...(r.leaf ? { receipt: r.leaf, check: receiptCheckUrl(r.leaf) } : {}) }))
    }
  };
  await env.store.cacheSet(key, file, 600).catch(() => undefined);
  return json(file);
}
