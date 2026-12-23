/**
 * Who is asking, for reads only a creator should see (which brokers they connected, and their agents' limits there).
 * The account page signs Nomad's view message with the person's sign-in wallet (no prompt) and sends it in headers;
 * without a valid signature these reads answer only what anyone may know.
 */
import { getAddress, isAddress, verifyMessage, type Address, type Hex } from "viem";
import { viewMessage } from "../agents/shared";
import { mainAccountOf } from "./agent-exec";

export const VIEW_HEADERS = { signer: "x-nomad-signer", at: "x-nomad-at", signature: "x-nomad-signature" } as const;
const FRESH_MS = 10 * 60_000;

/** The account of the person who signed this request, or null. */
export async function viewerAccount(req: Request): Promise<Address | null> {
  const signer = req.headers.get(VIEW_HEADERS.signer) ?? "";
  const at = Number(req.headers.get(VIEW_HEADERS.at));
  const signature = req.headers.get(VIEW_HEADERS.signature) ?? "";
  if (!isAddress(signer, { strict: false }) || !Number.isFinite(at) || Math.abs(Date.now() - at) > FRESH_MS || !/^0x[0-9a-fA-F]{2,4000}$/.test(signature)) return null;
  const s = getAddress(signer);
  const ok = await verifyMessage({ address: s, message: viewMessage(s, at), signature: signature as Hex }).catch(() => false);
  return ok ? getAddress(await mainAccountOf(s)) : null;
}
