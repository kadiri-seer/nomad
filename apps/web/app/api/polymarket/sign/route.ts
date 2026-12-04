/**
 * Builder signatures for a person's own Polymarket setup in their browser (creating their Deposit Wallet, its
 * approvals and the session key), so Polymarket's relayer pays the gas. The SDK asks here instead of holding Nomad's
 * builder secret (remoteBuilderSigning). Only for a signed-in Nomad user, a few times a minute; a builder signature
 * cannot move anyone's money.
 */
import { getAddress, isAddress, verifyMessage, type Hex } from "viem";
import { json, rateLimited } from "@/lib/server/account-routes";
import { builderHeaders, pmBuilder } from "@/lib/server/polymarket";
import { viewMessage } from "@/lib/agents/shared";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  if (await rateLimited(req, "pm-sign", 30)) return json({ error: "Too many requests. Wait a minute." }, 429);
  const b = pmBuilder();
  if (!b) return json({ error: "Polymarket is not set up on Nomad yet." }, 503);
  const signer = req.headers.get("x-nomad-signer") ?? "";
  const at = Number(req.headers.get("x-nomad-at"));
  const sig = req.headers.get("x-nomad-sig") ?? "";
  if (!isAddress(signer, { strict: false }) || !Number.isFinite(at) || Math.abs(Date.now() - at) > 10 * 60_000) return json({ error: "Sign in again." }, 401);
  const ok = await verifyMessage({ address: getAddress(signer), message: viewMessage(getAddress(signer), at), signature: sig as Hex }).catch(() => false);
  if (!ok) return json({ error: "Sign in again." }, 401);
  let r: { method?: unknown; path?: unknown; body?: unknown };
  try {
    r = await req.json();
  } catch {
    return json({ error: "Not JSON." }, 400);
  }
  if (typeof r.method !== "string" || !/^(GET|POST|PUT|DELETE|PATCH)$/.test(r.method) || typeof r.path !== "string" || !r.path.startsWith("/") || r.path.length > 300) return json({ error: "Not a request I sign." }, 400);
  if (r.body !== undefined && (typeof r.body !== "string" || r.body.length > 20_000)) return json({ error: "Not a request I sign." }, 400);
  return json(builderHeaders(b, { method: r.method, path: r.path, body: r.body as string | undefined }));
}
