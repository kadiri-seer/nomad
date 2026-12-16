/**
 * A read-only way to Robinhood Chain for the account pages, used when the browser cannot reach the public RPC
 * (blocked networks, rate limits): balances, token details, code and receipts. Nothing here can send anything.
 */
import { bundlerCall, json, rateLimited } from "@/lib/server/account-routes";
import { PUBLIC_RPC, USDG } from "@/lib/accounts/chain";

export const dynamic = "force-dynamic";

const ALLOWED = new Set([
  "eth_chainId",
  "eth_blockNumber",
  "eth_call",
  "eth_getBalance",
  "eth_getCode",
  "eth_gasPrice",
  "eth_maxPriorityFeePerGas",
  "eth_getBlockByNumber",
  "eth_getTransactionReceipt",
  "eth_getTransactionByHash"
]);

async function upstream(method: string, params: unknown[]) {
  if (process.env.ALCHEMY_RPC_URL?.trim()) return bundlerCall(method, params);
  const r = await fetch(PUBLIC_RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(15_000), cache: "no-store" });
  return (await r.json()) as { result?: unknown; error?: { code: number; message: string } };
}

export async function POST(req: Request) {
  let body: { id?: unknown; method?: unknown; params?: unknown };
  try {
    body = await req.json();
  } catch {
    return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Not JSON." } }, 400);
  }
  const id = body.id ?? null;
  const method = String(body.method ?? "");
  const params = Array.isArray(body.params) ? body.params : [];
  if (!ALLOWED.has(method)) return json({ jsonrpc: "2.0", id, error: { code: -32601, message: `${method} is not available here.` } });
  // eth_call only as a read at the latest block, with no value attached.
  if (method === "eth_call" && (params[0] as { value?: unknown } | undefined)?.value && BigInt(String((params[0] as { value: unknown }).value)) !== 0n) {
    return json({ jsonrpc: "2.0", id, error: { code: -32602, message: "Reads only." } });
  }
  if (await rateLimited(req, "account-rpc", 300)) return json({ jsonrpc: "2.0", id, error: { code: -32005, message: "Too many requests. Wait a minute and try again." } }, 429);
  try {
    const r = await upstream(method, params);
    return json({ jsonrpc: "2.0", id, ...(r.error ? { error: r.error } : { result: r.result }) });
  } catch (e) {
    console.error("account-rpc", (e as Error).message);
    return json({ jsonrpc: "2.0", id, error: { code: -32603, message: "The chain did not answer. Try again." } });
  }
}

/** GET ?usdg=0x…: one account's USDG through the same route, to check the backup path end to end. */
export async function GET(req: Request) {
  const a = new URL(req.url).searchParams.get("usdg") ?? "";
  if (!/^0x[0-9a-fA-F]{40}$/.test(a)) return json({ error: "Pass ?usdg=0x…" }, 400);
  if (await rateLimited(req, "account-rpc", 300)) return json({ error: "Too many requests. Wait a minute." }, 429);
  const data = `0x70a08231${a.slice(2).toLowerCase().padStart(64, "0")}`;
  const r = await upstream("eth_call", [{ to: USDG, data }, "latest"]).catch((e: Error) => ({ error: { code: -1, message: e.message.slice(0, 80) } }));
  if ("error" in r && r.error) return json({ error: r.error.message }, 502);
  return json({ account: a, usdg: Number(BigInt(String((r as { result: string }).result))) / 1e6 });
}
