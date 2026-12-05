/**
 * The Allow button: the person's signature from their sign-in wallet, for this app and its PKCE challenge, becomes a
 * one-time code sent back to the app's registered address.
 */
import { getAddress, isAddress, verifyMessage, type Hex } from "viem";
import { json, rateLimited } from "@/lib/server/account-routes";
import { mainAccountOf } from "@/lib/server/agent-exec";
import { oauthRedis } from "@/lib/server/mcp-env";
import { allowMessage, createCode, getClient } from "@/lib/server/oauth";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  if (await rateLimited(req, "oauth-approve", 20)) return json({ error: "Too many tries. Wait a minute." }, 429);
  const r = oauthRedis();
  if (!r) return json({ error: "Not set up." }, 503);
  let b: { client_id?: string; redirect_uri?: string; code_challenge?: string; code_challenge_method?: string; state?: string; signer?: string; at?: number; signature?: string };
  try {
    b = await req.json();
  } catch {
    return json({ error: "Not JSON." }, 400);
  }
  const client = await getClient(r, b.client_id ?? "");
  if (!client) return json({ error: "This app isn't registered with Nomad." }, 400);
  if (!b.redirect_uri || !client.redirectUris.includes(b.redirect_uri)) return json({ error: "The app's return address doesn't match what it registered." }, 400);
  if (b.code_challenge_method !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(b.code_challenge ?? "")) return json({ error: "The app must use PKCE (S256)." }, 400);
  if (typeof b.signer !== "string" || !isAddress(b.signer, { strict: false })) return json({ error: "Sign in again." }, 400);
  const at = Number(b.at);
  if (!Number.isFinite(at) || Math.abs(Date.now() - at) > 10 * 60_000) return json({ error: "The signature is too old. Try again." }, 400);
  const signer = getAddress(b.signer);
  const ok = await verifyMessage({ address: signer, message: allowMessage(client.id, client.name, signer, at), signature: b.signature as Hex }).catch(() => false);
  if (!ok) return json({ error: "The signature does not match." }, 403);
  const owner = getAddress(await mainAccountOf(signer));
  const code = await createCode(r, { client, redirectUri: b.redirect_uri, challenge: b.code_challenge!, signer, owner });
  const back = new URL(b.redirect_uri);
  back.searchParams.set("code", code);
  if (b.state) back.searchParams.set("state", b.state.slice(0, 500));
  return json({ redirect: back.toString() });
}
