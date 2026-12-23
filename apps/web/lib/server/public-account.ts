/**
 * A person's Public.com connection, for one of their hosted agents to trade in their Public brokerage account through
 * Public's hosted MCP server (https://mcp.public.com/mcp).
 *
 * Sign-in is Public's own (OAuth with PKCE, read from Public's authorization server metadata on Dec 23, 2026). Nomad
 * identifies itself with a client metadata document it hosts (PB_CLIENT_PATH), so Public needs no registration. Nomad
 * asks only to read and trade (trading.read, trading.write, marketdata) and for a renewal token (offline_access):
 * never for deposits, withdrawals, transfers or payment methods, which Public also offers. The person logs in on
 * Public's page; Public never passes their login to Nomad. Nomad keeps the sign-in encrypted, renews it when it runs
 * out, and forgets it, and asks Public to revoke it, when they disconnect.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { concat, hexToBytes, keccak256, toHex, type Address, type Hex } from "viem";
import type { RedisLike } from "../redis";
import { PB_MCP_URL, PB_RESOURCE } from "../public-com/shared";
import { mcpClient, type McpTool } from "./mcp";

const AUTH = "https://prod-api.154310543964.hellopublic.com/userapiauthservice/oauth2";
export const PB_AUTHORIZE_URL = `${AUTH}/authorize`;
export const PB_TOKEN_URL = `${AUTH}/token`;
export const PB_REVOKE_URL = `${AUTH}/revoke`;
export const PB_CALLBACK_PATH = "/api/public-com/callback";
/** Nomad's client metadata document; its URL is Nomad's client id at Public. */
export const PB_CLIENT_PATH = "/oauth/public-client.json";
/** Read and trade only. Never deposits.write, withdrawals.write, transfers.write or payment_methods.*. */
export const PB_SCOPES = "openid offline_access trading.read trading.write marketdata";
const SIGN_IN_TTL_S = 15 * 60;
const EARLY_MS = 60_000;

const K = {
  cred: (account: string) => `nomad:pb:cred:${account.toLowerCase()}`,
  state: (state: string) => `nomad:pb:state:${state}`,
  renewing: (account: string) => `nomad:pb:renewing:${account.toLowerCase()}`,
  linked: "nomad:pb:linked"
};

type PbCredential = { access: string; refresh: string | null; expiresAt: number | null; connectedAt: number; site: string; ended?: boolean };
export type PbStatus = { linked: boolean; expired: boolean; connectedAt: number | null };

export class PbNotLinked extends Error {}

const trim = (site: string) => site.replace(/\/$/, "");
export const pbClientId = (site: string) => `${trim(site)}${PB_CLIENT_PATH}`;
export const pbRedirect = (site: string) => `${trim(site)}${PB_CALLBACK_PATH}`;

/** The client metadata document Public reads to know Nomad. */
export function pbClientDocument(site: string) {
  return {
    client_id: pbClientId(site),
    client_name: "Nomad",
    client_uri: trim(site),
    logo_uri: `${trim(site)}/icon-192.png`,
    redirect_uris: [pbRedirect(site)],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
    scope: PB_SCOPES
  };
}

function keyOf(secret: Hex) {
  return Buffer.from(hexToBytes(keccak256(concat([secret, toHex("nomad-public-tokens")]))));
}
function seal(secret: Hex, value: unknown): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", keyOf(secret), iv);
  const body = Buffer.concat([c.update(JSON.stringify(value), "utf8"), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]).toString("base64");
}
function unseal<T>(secret: Hex, sealed: string): T | null {
  try {
    const raw = Buffer.from(sealed, "base64");
    const d = createDecipheriv("aes-256-gcm", keyOf(secret), raw.subarray(0, 12));
    d.setAuthTag(raw.subarray(12, 28));
    return JSON.parse(Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString("utf8")) as T;
  } catch {
    return null;
  }
}

type Deps = { redis: RedisLike; secret: Hex; fetchImpl?: typeof fetch; now?: () => number };

export type PbSession = { listTools(): Promise<McpTool[]>; call(name: string, args: Record<string, unknown>): Promise<string> };

const SIGN_IN_ENDED = "The Public sign-in has ended. Connect Public again on the account page.";

export function publicAccounts(d: Deps) {
  const now = d.now ?? (() => Date.now());
  const f = d.fetchImpl ?? fetch;
  const load = async (account: string) => {
    const raw = (await d.redis.cmd(["GET", K.cred(account)])) as string | null;
    return raw ? unseal<PbCredential>(d.secret, raw) : null;
  };
  const save = async (account: string, c: PbCredential) => {
    await d.redis.cmd(["SET", K.cred(account), seal(d.secret, c)]);
    await d.redis.cmd(["SADD", K.linked, account.toLowerCase()]);
  };
  const token = async (params: Record<string, string>) => {
    const r = await f(PB_TOKEN_URL, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, body: new URLSearchParams(params).toString(), cache: "no-store", signal: AbortSignal.timeout(20_000) });
    const j = (await r.json().catch(() => null)) as { access_token?: string; refresh_token?: string; expires_in?: number; error?: string; error_description?: string } | null;
    return { ok: r.ok && !!j?.access_token, status: r.status, j };
  };
  const expiry = (seconds: unknown) => (Number(seconds) > 0 ? now() + Number(seconds) * 1000 : null);

  const fresh = async (account: string): Promise<PbCredential> => {
    const c = await load(account);
    if (!c) throw new PbNotLinked("Public isn't connected.");
    if (c.ended) throw new PbNotLinked(SIGN_IN_ENDED);
    if (c.expiresAt === null || c.expiresAt - EARLY_MS > now()) return c;
    if (!c.refresh) {
      await save(account, { ...c, ended: true });
      throw new PbNotLinked(SIGN_IN_ENDED);
    }
    if (!(await d.redis.cmd(["SET", K.renewing(account), "1", "NX", "EX", 30]))) {
      await new Promise((r) => setTimeout(r, 1500));
      const again = await load(account);
      if (again && !again.ended && (again.expiresAt === null || again.expiresAt - EARLY_MS > now())) return again;
      throw new Error("Public's sign-in is being renewed. Try again in a moment.");
    }
    try {
      const t = await token({ grant_type: "refresh_token", refresh_token: c.refresh, client_id: pbClientId(c.site), resource: PB_RESOURCE });
      if (!t.ok) {
        if (t.status >= 400 && t.status < 500) {
          await save(account, { ...c, ended: true });
          throw new PbNotLinked(SIGN_IN_ENDED);
        }
        throw new Error(`Public did not renew the sign-in (HTTP ${t.status}).`);
      }
      const next: PbCredential = { ...c, access: t.j!.access_token!, refresh: t.j!.refresh_token ?? c.refresh, expiresAt: expiry(t.j!.expires_in) };
      await save(account, next);
      return next;
    } finally {
      await d.redis.cmd(["DEL", K.renewing(account)]);
    }
  };

  return {
    /** Public's sign-in page for this Nomad account (one-use state, PKCE). */
    async start(account: Address, site: string): Promise<string> {
      const state = randomBytes(24).toString("base64url");
      const verifier = randomBytes(48).toString("base64url");
      const challenge = createHash("sha256").update(verifier).digest("base64url");
      await d.redis.cmd(["SET", K.state(state), seal(d.secret, { account: account.toLowerCase(), verifier, site: trim(site) }), "EX", SIGN_IN_TTL_S]);
      const u = new URL(PB_AUTHORIZE_URL);
      const params = { response_type: "code", client_id: pbClientId(site), redirect_uri: pbRedirect(site), state, scope: PB_SCOPES, code_challenge: challenge, code_challenge_method: "S256", resource: PB_RESOURCE };
      for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
      return u.toString();
    },

    /** Finishes a sign-in: swaps the one-use code for the sign-in and keeps it encrypted. */
    async finish(state: string, code: string): Promise<{ account: string }> {
      const raw = (await d.redis.cmd(["GET", K.state(state)])) as string | null;
      const s = raw ? unseal<{ account: string; verifier: string; site: string }>(d.secret, raw) : null;
      if (!s) throw new Error("This sign-in expired. Start again from your account page.");
      await d.redis.cmd(["DEL", K.state(state)]);
      const t = await token({ grant_type: "authorization_code", code, redirect_uri: pbRedirect(s.site), client_id: pbClientId(s.site), code_verifier: s.verifier, resource: PB_RESOURCE });
      if (!t.ok) throw new Error(`Public did not finish the sign-in (${t.j?.error_description ?? t.j?.error ?? `HTTP ${t.status}`}). Try again.`.slice(0, 200));
      await save(s.account, { access: t.j!.access_token!, refresh: t.j!.refresh_token ?? null, expiresAt: expiry(t.j!.expires_in), connectedAt: now(), site: s.site });
      return { account: s.account };
    },

    async status(account: string): Promise<PbStatus> {
      const c = await load(account);
      if (!c) return { linked: false, expired: false, connectedAt: null };
      const ranOut = c.expiresAt !== null && c.expiresAt <= now() && !c.refresh;
      return { linked: true, expired: !!c.ended || ranOut, connectedAt: c.connectedAt };
    },

    /** A session on Public's MCP server as this person. A sign-in Public has ended is marked, so the page asks again. */
    async session(account: string): Promise<PbSession> {
      let c = await fresh(account);
      const open = (cred: PbCredential) => mcpClient(PB_MCP_URL, { headers: { authorization: `Bearer ${cred.access}` }, fetchImpl: f, timeoutMs: 25_000 });
      let mcp = open(c);
      let retried = false;
      const watch = async <T>(run: () => Promise<T>): Promise<T> => {
        try {
          return await run();
        } catch (e) {
          if (!/HTTP 401|invalid[_ ]token/i.test((e as Error).message)) throw e;
          if (!retried && c.refresh) {
            retried = true;
            await save(account, { ...c, expiresAt: 0 });
            c = await fresh(account);
            mcp = open(c);
            return watch(run);
          }
          await save(account, { ...c, ended: true });
          throw new PbNotLinked(SIGN_IN_ENDED);
        }
      };
      return { listTools: () => watch(() => mcp.listTools()), call: (name, args) => watch(() => mcp.call(name, args)) };
    },

    async unlink(account: string) {
      const c = await load(account);
      await d.redis.cmd(["DEL", K.cred(account)]);
      await d.redis.cmd(["SREM", K.linked, account.toLowerCase()]);
      if (!c) return;
      for (const [t, hint] of [[c.refresh, "refresh_token"], [c.access, "access_token"]] as const) {
        if (!t) continue;
        const body = new URLSearchParams({ token: t, token_type_hint: hint, client_id: pbClientId(c.site) });
        await f(PB_REVOKE_URL, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: body.toString(), cache: "no-store", signal: AbortSignal.timeout(10_000) }).catch(() => null);
      }
    }
  };
}
export type PublicAccounts = ReturnType<typeof publicAccounts>;
