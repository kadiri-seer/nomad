/**
 * A person's Interactive Brokers connection, for one of their hosted agents to suggest or place trades in their IBKR
 * account through IBKR's MCP server (https://api.ibkr.com/v1/api/mcp-public).
 *
 * Sign-in is IBKR's own (OAuth with PKCE, read from https://api.ibkr.com/.well-known/oauth-authorization-server on
 * Dec 23, 2026). IBKR takes dynamic client registration, so Nomad registers itself once per site address, the first
 * time someone connects. The person logs in on IBKR's page and picks the account; IBKR never passes their login to
 * Nomad. IBKR gives a renewal token, which Nomad uses when the sign-in runs out; when IBKR ends the sign-in (IBKR asks
 * autonomous traders to renew every 7 days), the person connects again, and their account page says so.
 * Nomad keeps the sign-in encrypted and forgets it, and asks IBKR to revoke it, when they disconnect.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { concat, hexToBytes, keccak256, toHex, type Address, type Hex } from "viem";
import type { RedisLike } from "../redis";
import { IB_MCP_URL } from "../ibkr/shared";
import { mcpClient, type McpTool } from "./mcp";

export const IB_AUTHORIZE_URL = "https://api.ibkr.com/oauth2/authorize";
export const IB_TOKEN_URL = "https://api.ibkr.com/oauth2/api/v1/token";
export const IB_REGISTER_URL = "https://api.ibkr.com/oauth2/register";
export const IB_REVOKE_URL = "https://api.ibkr.com/oauth2/api/v1/token/revoke";
export const IB_CALLBACK_PATH = "/api/ibkr/callback";
export const IB_SCOPES = "mcp.read mcp.write mcp.orders.stage mcp.orders.submit";
const SIGN_IN_TTL_S = 15 * 60;
/** Renew a little before IBKR's sign-in runs out. */
const EARLY_MS = 60_000;

const K = {
  cred: (account: string) => `nomad:ib:cred:${account.toLowerCase()}`,
  state: (state: string) => `nomad:ib:state:${state}`,
  client: (redirect: string) => `nomad:ib:client:${redirect}`,
  renewing: (account: string) => `nomad:ib:renewing:${account.toLowerCase()}`,
  linked: "nomad:ib:linked"
};

/** Nomad's registration at IBKR. */
export type IbClient = { id: string; secret?: string; auth: "none" | "client_secret_post" | "client_secret_basic" };
type IbCredential = { access: string; refresh: string | null; expiresAt: number | null; connectedAt: number; client: IbClient; redirect: string; ended?: boolean };
export type IbStatus = { linked: boolean; expired: boolean; connectedAt: number | null };

export class IbNotLinked extends Error {}

export const ibRedirect = (site: string) => `${site.replace(/\/$/, "")}${IB_CALLBACK_PATH}`;

function keyOf(secret: Hex) {
  return Buffer.from(hexToBytes(keccak256(concat([secret, toHex("nomad-ibkr-tokens")]))));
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

export type IbSession = { listTools(): Promise<McpTool[]>; call(name: string, args: Record<string, unknown>): Promise<string> };

const SIGN_IN_ENDED = "The Interactive Brokers sign-in has ended. Connect IBKR again on the account page.";

export function ibkrAccounts(d: Deps) {
  const now = d.now ?? (() => Date.now());
  const f = d.fetchImpl ?? fetch;
  const load = async (account: string) => {
    const raw = (await d.redis.cmd(["GET", K.cred(account)])) as string | null;
    return raw ? unseal<IbCredential>(d.secret, raw) : null;
  };
  const save = async (account: string, c: IbCredential) => {
    await d.redis.cmd(["SET", K.cred(account), seal(d.secret, c)]);
    await d.redis.cmd(["SADD", K.linked, account.toLowerCase()]);
  };

  /** Nomad's registration for this redirect address, made the first time someone connects. */
  const client = async (redirect: string, site: string): Promise<IbClient> => {
    const raw = (await d.redis.cmd(["GET", K.client(redirect)])) as string | null;
    const kept = raw ? unseal<IbClient>(d.secret, raw) : null;
    if (kept) return kept;
    const r = await f(IB_REGISTER_URL, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        client_name: "Nomad",
        client_uri: site.replace(/\/$/, ""),
        logo_uri: `${site.replace(/\/$/, "")}/icon-192.png`,
        redirect_uris: [redirect],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        scope: IB_SCOPES
      }),
      cache: "no-store",
      signal: AbortSignal.timeout(20_000)
    });
    const j = (await r.json().catch(() => null)) as { client_id?: string; client_secret?: string; token_endpoint_auth_method?: string; error?: string; error_description?: string } | null;
    if (!r.ok || !j?.client_id) throw new Error(`Interactive Brokers did not register Nomad (${j?.error_description ?? j?.error ?? `HTTP ${r.status}`}).`.slice(0, 200));
    const auth = j.token_endpoint_auth_method === "client_secret_basic" || j.token_endpoint_auth_method === "client_secret_post" ? j.token_endpoint_auth_method : j.client_secret ? "client_secret_post" : "none";
    const c: IbClient = { id: j.client_id, ...(j.client_secret ? { secret: j.client_secret } : {}), auth };
    await d.redis.cmd(["SET", K.client(redirect), seal(d.secret, c)]);
    return c;
  };

  /** A token request, authenticated as IBKR registered Nomad. */
  const token = async (c: IbClient, params: Record<string, string>) => {
    const body = new URLSearchParams({ ...params, client_id: c.id, ...(c.auth === "client_secret_post" && c.secret ? { client_secret: c.secret } : {}) });
    const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded", accept: "application/json" };
    if (c.auth === "client_secret_basic" && c.secret) headers.authorization = `Basic ${Buffer.from(`${encodeURIComponent(c.id)}:${encodeURIComponent(c.secret)}`).toString("base64")}`;
    const r = await f(IB_TOKEN_URL, { method: "POST", headers, body: body.toString(), cache: "no-store", signal: AbortSignal.timeout(20_000) });
    const j = (await r.json().catch(() => null)) as { access_token?: string; refresh_token?: string; expires_in?: number; error?: string; error_description?: string } | null;
    return { ok: r.ok && !!j?.access_token, status: r.status, j };
  };
  const expiry = (seconds: unknown) => (Number(seconds) > 0 ? now() + Number(seconds) * 1000 : null);

  /** A current sign-in, renewed with IBKR's renewal token when it has run out. */
  const fresh = async (account: string): Promise<IbCredential> => {
    const c = await load(account);
    if (!c) throw new IbNotLinked("Interactive Brokers isn't connected.");
    if (c.ended) throw new IbNotLinked(SIGN_IN_ENDED);
    if (c.expiresAt === null || c.expiresAt - EARLY_MS > now()) return c;
    if (!c.refresh) {
      await save(account, { ...c, ended: true });
      throw new IbNotLinked(SIGN_IN_ENDED);
    }
    // One renewal at a time: IBKR may replace the renewal token each time.
    if (!(await d.redis.cmd(["SET", K.renewing(account), "1", "NX", "EX", 30]))) {
      await new Promise((r) => setTimeout(r, 1500));
      const again = await load(account);
      if (again && !again.ended && (again.expiresAt === null || again.expiresAt - EARLY_MS > now())) return again;
      throw new Error("IBKR's sign-in is being renewed. Try again in a moment.");
    }
    try {
      const t = await token(c.client, { grant_type: "refresh_token", refresh_token: c.refresh, resource: IB_MCP_URL });
      if (!t.ok) {
        if (t.status >= 400 && t.status < 500) {
          await save(account, { ...c, ended: true });
          throw new IbNotLinked(SIGN_IN_ENDED);
        }
        throw new Error(`Interactive Brokers did not renew the sign-in (HTTP ${t.status}).`);
      }
      const next: IbCredential = { ...c, access: t.j!.access_token!, refresh: t.j!.refresh_token ?? c.refresh, expiresAt: expiry(t.j!.expires_in) };
      await save(account, next);
      return next;
    } finally {
      await d.redis.cmd(["DEL", K.renewing(account)]);
    }
  };

  return {
    /** IBKR's sign-in page for this Nomad account (one-use state, PKCE). Registers Nomad at IBKR the first time. */
    async start(account: Address, site: string): Promise<string> {
      const redirect = ibRedirect(site);
      const c = await client(redirect, site);
      const state = randomBytes(24).toString("base64url");
      const verifier = randomBytes(48).toString("base64url");
      const challenge = createHash("sha256").update(verifier).digest("base64url");
      await d.redis.cmd(["SET", K.state(state), seal(d.secret, { account: account.toLowerCase(), verifier, redirect, client: c }), "EX", SIGN_IN_TTL_S]);
      const u = new URL(IB_AUTHORIZE_URL);
      const params = { response_type: "code", client_id: c.id, redirect_uri: redirect, state, scope: IB_SCOPES, code_challenge: challenge, code_challenge_method: "S256", resource: IB_MCP_URL };
      for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
      return u.toString();
    },

    /** Finishes a sign-in: swaps the one-use code for the sign-in and keeps it encrypted. */
    async finish(state: string, code: string): Promise<{ account: string }> {
      const raw = (await d.redis.cmd(["GET", K.state(state)])) as string | null;
      const s = raw ? unseal<{ account: string; verifier: string; redirect: string; client: IbClient }>(d.secret, raw) : null;
      if (!s) throw new Error("This sign-in expired. Start again from your account page.");
      await d.redis.cmd(["DEL", K.state(state)]);
      const t = await token(s.client, { grant_type: "authorization_code", code, redirect_uri: s.redirect, code_verifier: s.verifier, resource: IB_MCP_URL });
      if (!t.ok) throw new Error(`Interactive Brokers did not finish the sign-in (${t.j?.error_description ?? t.j?.error ?? `HTTP ${t.status}`}). Try again.`.slice(0, 200));
      await save(s.account, { access: t.j!.access_token!, refresh: t.j!.refresh_token ?? null, expiresAt: expiry(t.j!.expires_in), connectedAt: now(), client: s.client, redirect: s.redirect });
      return { account: s.account };
    },

    async status(account: string): Promise<IbStatus> {
      const c = await load(account);
      if (!c) return { linked: false, expired: false, connectedAt: null };
      const ranOut = c.expiresAt !== null && c.expiresAt <= now() && !c.refresh;
      return { linked: true, expired: !!c.ended || ranOut, connectedAt: c.connectedAt };
    },

    /** A session on IBKR's MCP server as this person. A sign-in IBKR has ended is marked, so the page asks again. */
    async session(account: string): Promise<IbSession> {
      let c = await fresh(account);
      const open = (cred: IbCredential) => mcpClient(IB_MCP_URL, { headers: { authorization: `Bearer ${cred.access}` }, fetchImpl: f, timeoutMs: 25_000 });
      let mcp = open(c);
      let retried = false;
      const watch = async <T>(run: () => Promise<T>): Promise<T> => {
        try {
          return await run();
        } catch (e) {
          if (!/HTTP 401|invalid[_ ]token/i.test((e as Error).message)) throw e;
          // The sign-in ran out early: renew once, then give up.
          if (!retried && c.refresh) {
            retried = true;
            await save(account, { ...c, expiresAt: 0 });
            c = await fresh(account);
            mcp = open(c);
            return watch(run);
          }
          await save(account, { ...c, ended: true });
          throw new IbNotLinked(SIGN_IN_ENDED);
        }
      };
      return { listTools: () => watch(() => mcp.listTools()), call: (name, args) => watch(() => mcp.call(name, args)) };
    },

    async unlink(account: string) {
      const c = await load(account);
      await d.redis.cmd(["DEL", K.cred(account)]);
      await d.redis.cmd(["SREM", K.linked, account.toLowerCase()]);
      if (!c) return;
      // Best effort: ask IBKR to end the sign-in too.
      for (const [t, hint] of [[c.refresh, "refresh_token"], [c.access, "access_token"]] as const) {
        if (!t) continue;
        const body = new URLSearchParams({ token: t, token_type_hint: hint, client_id: c.client.id, ...(c.client.secret ? { client_secret: c.client.secret } : {}) });
        await f(IB_REVOKE_URL, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: body.toString(), cache: "no-store", signal: AbortSignal.timeout(10_000) }).catch(() => null);
      }
    }
  };
}
export type IbkrAccounts = ReturnType<typeof ibkrAccounts>;
