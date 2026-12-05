/**
 * Sign-in for apps that connect to Nomad (ChatGPT, Claude and other MCP clients): OAuth 2.1 with PKCE and dynamic
 * client registration, the way both apps connect to a remote MCP server.
 *
 * An app registers itself, sends the person to /oauth/authorize, where they sign in with Google and tap Allow (a
 * signature from their sign-in wallet), then trades the one-time code for tokens. A token lets the app read and manage
 * that person's agents through /mcp, never move their money. Only hashes of codes and tokens are stored.
 */
import { createHash, randomBytes } from "node:crypto";
import type { Address } from "viem";
import type { RedisLike } from "../redis";
import { WEBSITE } from "../site";

export const ISSUER = WEBSITE;
export const MCP_RESOURCE = `${WEBSITE}/mcp`;
export const SCOPE = "agents";
const CODE_TTL = 300;
const ACCESS_TTL = 3600;
const REFRESH_TTL = 60 * 86_400;
const CLIENT_TTL = 400 * 86_400;

export type OAuthClient = { id: string; name: string; redirectUris: string[]; createdAt: number };
export type Grant = { clientId: string; clientName: string; signer: Address; owner: Address; scope: string; at: number };

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const token = (prefix: string) => `${prefix}${randomBytes(32).toString("base64url")}`;
const b64url = (buf: Buffer) => buf.toString("base64url");

async function put(r: RedisLike, key: string, value: unknown, ttl: number) {
  await r.cmd(["SET", key, JSON.stringify(value)]);
  await r.cmd(["EXPIRE", key, ttl]);
}
async function get<T>(r: RedisLike, key: string): Promise<T | null> {
  const v = await r.cmd(["GET", key]);
  if (typeof v !== "string") return null;
  try {
    return JSON.parse(v) as T;
  } catch {
    return null;
  }
}

/** Where an app may send people back to: its own https address, or a local one for desktop apps. */
export function validRedirect(u: unknown): u is string {
  if (typeof u !== "string" || u.length > 400) return false;
  try {
    const url = new URL(u);
    if (url.hash) return false;
    if (url.protocol === "https:") return true;
    return url.protocol === "http:" && (url.hostname === "localhost" || url.hostname === "127.0.0.1");
  } catch {
    return false;
  }
}

/** Dynamic client registration (RFC 7591): public clients only, PKCE required. */
export async function registerClient(r: RedisLike, body: { client_name?: unknown; redirect_uris?: unknown }, now = Date.now()) {
  const uris = Array.isArray(body.redirect_uris) ? body.redirect_uris : [];
  if (!uris.length || uris.length > 5 || !uris.every(validRedirect)) throw new Error("redirect_uris must be 1 to 5 https addresses (or localhost).");
  const name = typeof body.client_name === "string" && body.client_name.trim() ? body.client_name.trim().replace(/[^\p{L}\p{N} ._()-]/gu, "").slice(0, 60) : "An app";
  const client: OAuthClient = { id: `nmc_${randomBytes(12).toString("hex")}`, name, redirectUris: uris as string[], createdAt: now };
  await put(r, `oauth:client:${client.id}`, client, CLIENT_TTL);
  return client;
}
export const getClient = (r: RedisLike, id: string) => (/^nmc_[0-9a-f]{24}$/.test(id) ? get<OAuthClient>(r, `oauth:client:${id}`) : Promise.resolve(null));

/** What the person signs to let an app manage their agents. */
export const allowMessage = (clientId: string, clientName: string, signer: Address, at: number) =>
  `Nomad: allow ${clientName} (${clientId}) to see and manage my agents for ${signer.toLowerCase()} at ${at}. It cannot move my money.`;

/** A one-time code for an approved request, bound to the app, its return address and its PKCE challenge. */
export async function createCode(r: RedisLike, req: { client: OAuthClient; redirectUri: string; challenge: string; signer: Address; owner: Address }, now = Date.now()) {
  const code = token("nmo_");
  await put(r, `oauth:code:${hash(code)}`, { clientId: req.client.id, clientName: req.client.name, redirectUri: req.redirectUri, challenge: req.challenge, signer: req.signer, owner: req.owner, at: now }, CODE_TTL);
  return code;
}

async function issue(r: RedisLike, grant: Grant) {
  const access = token("nma_");
  const refresh = token("nmr_");
  await put(r, `oauth:at:${hash(access)}`, grant, ACCESS_TTL);
  await put(r, `oauth:rt:${hash(refresh)}`, grant, REFRESH_TTL);
  await r.cmd(["SADD", `oauth:grants:${grant.signer.toLowerCase()}`, `${grant.clientId}:${hash(refresh)}`]);
  return { access_token: access, token_type: "Bearer", expires_in: ACCESS_TTL, refresh_token: refresh, scope: grant.scope };
}

export class OAuthError extends Error {
  constructor(
    readonly code: "invalid_request" | "invalid_grant" | "invalid_client" | "unsupported_grant_type",
    message: string
  ) {
    super(message);
  }
}

/** The token endpoint: a code (with its PKCE verifier) or a refresh token, for tokens. Codes and refresh tokens work once. */
export async function exchange(r: RedisLike, form: URLSearchParams, now = Date.now()) {
  const grantType = form.get("grant_type");
  const clientId = form.get("client_id") ?? "";
  if (grantType === "authorization_code") {
    const code = form.get("code") ?? "";
    const verifier = form.get("code_verifier") ?? "";
    const key = `oauth:code:${hash(code)}`;
    const c = await get<{ clientId: string; clientName: string; redirectUri: string; challenge: string; signer: Address; owner: Address }>(r, key);
    await r.cmd(["DEL", key]);
    if (!c) throw new OAuthError("invalid_grant", "The code is unknown, used or expired.");
    if (c.clientId !== clientId) throw new OAuthError("invalid_grant", "The code was issued to another app.");
    if ((form.get("redirect_uri") ?? c.redirectUri) !== c.redirectUri) throw new OAuthError("invalid_grant", "redirect_uri does not match.");
    if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || b64url(createHash("sha256").update(verifier).digest()) !== c.challenge) throw new OAuthError("invalid_grant", "The PKCE verifier does not match.");
    return issue(r, { clientId: c.clientId, clientName: c.clientName, signer: c.signer, owner: c.owner, scope: SCOPE, at: now });
  }
  if (grantType === "refresh_token") {
    const refresh = form.get("refresh_token") ?? "";
    const key = `oauth:rt:${hash(refresh)}`;
    const g = await get<Grant>(r, key);
    await r.cmd(["DEL", key]);
    if (!g) throw new OAuthError("invalid_grant", "The refresh token is unknown, used or revoked.");
    if (clientId && g.clientId !== clientId) throw new OAuthError("invalid_grant", "The refresh token was issued to another app.");
    await r.cmd(["SREM", `oauth:grants:${g.signer.toLowerCase()}`, `${g.clientId}:${hash(refresh)}`]);
    return issue(r, { ...g, at: now });
  }
  throw new OAuthError("unsupported_grant_type", "Use authorization_code or refresh_token.");
}

/** The grant behind an access token, or null. */
export const verifyAccess = (r: RedisLike, accessToken: string) => (/^nma_[A-Za-z0-9_-]{43}$/.test(accessToken) ? get<Grant>(r, `oauth:at:${hash(accessToken)}`) : Promise.resolve(null));

/** Revocation (RFC 7009): forgets a refresh or access token; unknown tokens are fine. */
export async function revoke(r: RedisLike, t: string) {
  for (const k of [`oauth:rt:${hash(t)}`, `oauth:at:${hash(t)}`]) {
    const g = await get<Grant>(r, k);
    if (g) {
      await r.cmd(["DEL", k]);
      await r.cmd(["SREM", `oauth:grants:${g.signer.toLowerCase()}`, `${g.clientId}:${hash(t)}`]);
    }
  }
}

/** The OAuth server's metadata (RFC 8414). */
export const authServerMetadata = () => ({
  issuer: ISSUER,
  authorization_endpoint: `${ISSUER}/oauth/authorize`,
  token_endpoint: `${ISSUER}/api/oauth/token`,
  registration_endpoint: `${ISSUER}/api/oauth/register`,
  revocation_endpoint: `${ISSUER}/api/oauth/revoke`,
  response_types_supported: ["code"],
  grant_types_supported: ["authorization_code", "refresh_token"],
  code_challenge_methods_supported: ["S256"],
  token_endpoint_auth_methods_supported: ["none"],
  scopes_supported: [SCOPE],
  service_documentation: `${ISSUER}/docs`
});

/** The MCP server's protected-resource metadata (RFC 9728). */
export const resourceMetadata = () => ({ resource: MCP_RESOURCE, authorization_servers: [ISSUER], scopes_supported: [SCOPE], bearer_methods_supported: ["header"], resource_name: "Nomad" });

export const CORS = { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, POST, OPTIONS", "access-control-allow-headers": "authorization, content-type, mcp-protocol-version, mcp-session-id", "access-control-expose-headers": "www-authenticate, mcp-session-id" };
