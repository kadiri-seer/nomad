/**
 * Temporary: which functions Pons' v3 contracts have (by their 4-byte selectors in the deployed code) and what Pons'
 * public Launch API says. Reads only; nothing is signed or sent. Removed once the build is done.
 */
import { createPublicClient, http, toFunctionSelector, type Address, type Hex } from "viem";
import { json, rateLimited } from "@/lib/server/account-routes";
import { CHAIN_ID, PUBLIC_RPC } from "@/lib/accounts/chain";

const robinhoodChain = { id: CHAIN_ID, name: "Robinhood Chain", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [PUBLIC_RPC] } } } as const;

export const dynamic = "force-dynamic";
const C = {
  factory: "0x134216dE473810945cD63d6c874e7a5c42E64ced",
  hook: "0xB496109611aAFb4F4B3792fff19F7bc80e5D65Cc",
  escrow: "0xBb7CfC31ce0f041D8C63C6A21d8C1076e29EE95C",
  v2escrow: "0xd3AFEB2a57f70eF218Aa82451c51B2fb0416Ac9e"
} as const;
const SIGS = [
  "transferCreatorFeeRecipient(address,address)",
  "acceptCreatorFeeRecipient(address)",
  "pendingCreatorFeeRecipient(address)",
  "setBuybackEnabled(address,bool)",
  "setBuyback(address,bool)",
  "toggleBuyback(address)",
  "setBuybackEnabled(bytes32,bool)",
  "launches(bytes32)",
  "poolIdOf(address)",
  "poolIds(address)",
  "tokenPoolId(address)",
  "hookOf(address)",
  "feeEscrow()",
  "buybackVault()",
  "balanceOf(address)",
  "balanceOfToken(address,address)",
  "claim()",
  "claim(uint256)",
  "claimTo(address,uint256)",
  "claimToken(address)",
  "claimToken(address,uint256)",
  "claimTokenTo(address,address,uint256)",
  "creatorFeeRecipient(address)",
  "creatorOf(address)",
  "launchOf(address)",
  "launchRecord(address)"
];
const IMPL = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";

export async function GET(req: Request) {
  if (await rateLimited(req, "pons-check", 5)) return json({ error: "Too many requests." }, 429);
  const pc = createPublicClient({ chain: robinhoodChain, transport: http(PUBLIC_RPC, { timeout: 15_000 }) });
  const out: Record<string, unknown> = {};
  for (const [name, addr] of Object.entries(C)) {
    let code = (await pc.getCode({ address: addr as Address }).catch(() => undefined)) ?? "0x";
    let impl: string | null = null;
    const slot = await pc.getStorageAt({ address: addr as Address, slot: IMPL as Hex }).catch(() => null);
    if (slot && BigInt(slot) !== 0n) {
      impl = `0x${slot.slice(-40)}`;
      code = (await pc.getCode({ address: impl as Address }).catch(() => undefined)) ?? code;
    }
    out[name] = { codeBytes: (code.length - 2) / 2, impl, has: SIGS.filter((s) => code.toLowerCase().includes(toFunctionSelector(`function ${s}`).slice(2))) };
  }
  const api = async (p: string) => {
    const r = await fetch(`https://launchapi.ponsfamily.com${p}`, { headers: { "user-agent": "nomad-check/1.0", accept: "application/json" }, cache: "no-store", signal: AbortSignal.timeout(15_000) }).catch((e) => ({ error: String(e) }) as const);
    if ("error" in r) return r;
    return { status: r.status, body: (await r.text()).slice(0, 2500) };
  };
  out.status = await api("/v1/status");
  const full = await fetch("https://launchapi.ponsfamily.com/v1/quote-assets", { headers: { "user-agent": "nomad-check/1.0" }, cache: "no-store" }).then((r) => r.json()).catch(() => null);
  const list = (Array.isArray(full) ? full : (full?.assets ?? full?.quote_assets ?? full?.data ?? [])) as { symbol?: string; pair_token?: string }[];
  out.quoteKeys = full && !Array.isArray(full) ? Object.keys(full) : null;
  out.quoteSymbols = list.map((a) => a.symbol).join(" ");
  out.stable = list.filter((a) => /USD/i.test(a.symbol ?? "")).map((a) => `${a.symbol} ${a.pair_token}`);
  return json(out);
}
