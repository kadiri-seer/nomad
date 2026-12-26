/**
 * A person's Liquid connection, for one of their hosted agents to trade in their Liquid account through Co-Invest
 * Computer, Liquid's hosted MCP server for agents (https://coinvest-computer.liquid.trade/mcp).
 *
 * Sign-in is Liquid's own: OAuth 2.1 with PKCE, read from Liquid's authorization server metadata on Dec 26, 2026.
 * Nomad registers itself once per site with Liquid's dynamic client registration, as a public client (no secret),
 * and asks only for read and trade: Liquid's sign-in can never withdraw or transfer funds or change account
 * settings. The person logs in on Liquid's page; Liquid never passes their login to Nomad. Nomad keeps the sign-in
 * encrypted, renews it when it runs out, and forgets it when they disconnect.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { concat, hexToBytes, keccak256, toHex, type Address, type Hex } from "viem";
import type { RedisLike } from "../redis";
import { LQ_BASE, LQ_MCP_URL } from "../liquid/shared";
import { mcpClient, type McpTool } from "./mcp";

export const LQ_AUTHORIZE_URL = `${LQ_BASE}/oauth/authorize`;
export const LQ_TOKEN_URL = `${LQ_BASE}/oauth/token`;
export const LQ_REGISTER_URL = `${LQ_BASE}/oauth/register`;
export const LQ_CALLBACK_PATH = "/api/liquid/callback";
export const LQ_SCOPES = "read trade";
const SIGN_IN_TTL_S = 15 * 60;
const EARLY_MS = 60_000;

const K = {
  cred: (account: string) => `nomad:lq:cred:${account.toLowerCase()}`,
  state: (state: string) => `nomad:lq:state:${state}`,
  renewing: (account: string) => `nomad:lq:renewing:${account.toLowerCase()}`,
  client: (site: string) => `nomad:lq:client:${site}`,
  linked: "nomad:lq:linked"
};

type LqCredential = { access: string; refresh: string | null; expiresAt: number | null; connectedAt: number; site: string; client: string; ended?: boolean };
export type LqStatus = { linked: boolean; expired: boolean; connectedAt: number | null };
export type LqSession = { listTools(): Promise<McpTool[]>; call(name: string, args: Record<string, unknown>): Promise<string> };

export class LqNotLinked extends Error {}

const trim = (site: string) => site.replace(/\/$/, "");
export const lqRedirect = (site: string) => `${trim(site)}${LQ_CALLBACK_PATH}`;

function keyOf(secret: Hex) {
  return Buffer.from(hexToBytes(keccak256(concat([secret, toHex("nomad-liquid-tokens")]))));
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
const SIGN_IN_ENDED = "The Liquid sign-in has ended. Connect Liquid again on the account page.";

export function liquidAccounts(d: Deps) {
  const now = d.now ?? (() => Date.now());
  const f = d.fetchImpl ?? fetch;
  const load = async (account: string) => {
    const raw = (await d.redis.cmd(["GET", K.cred(account)])) as string | null;
    return raw ? unseal<LqCredential>(d.secret, raw) : null;
  };
  const save = async (account: string, c: LqCredential) => {
    await d.redis.cmd(["SET", K.cred(account), seal(d.secret, c)]);
    await d.redis.cmd(["SADD", K.linked, account.toLowerCase()]);
  };
  const token = async (params: Record<string, string>) => {
    const r = await f(LQ_TOKEN_URL, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, body: new URLSearchParams(params).toString(), cache: "no-store", signal: AbortSignal.timeout(20_000) });
    const j = (await r.json().catch(() => null)) as { access_token?: string; refresh_token?: string; expires_in?: number; error?: string; error_description?: string } | null;
    return { ok: r.ok && !!j?.access_token, status: r.status, j };
  };
  const expiry = (seconds: unknown) => (Number(seconds) > 0 ? now() + Number(seconds) * 1000 : null);

  /** Nomad's client id at Liquid for this site, registered once and kept. */
  const clientId = async (site: string): Promise<string> => {
    const kept = (await d.redis.cmd(["GET", K.client(site)])) as string | null;
    if (kept) return kept;
    const r = await f(LQ_REGISTER_URL, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ client_name: "Nomad", client_uri: site, logo_uri: `${site}/icon-192.png`, redirect_uris: [lqRedirect(site)], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none", scope: LQ_SCOPES }),
      cache: "no-store",
      signal: AbortSignal.timeout(20_000)
    });
    const j = (await r.json().catch(() => null)) as { client_id?: string } | null;
    if (!r.ok || !j?.client_id || !/^[\w.:-]{4,200}$/.test(j.client_id)) throw new Error(`Liquid did not register Nomad (HTTP ${r.status}). Try again.`);
    await d.redis.cmd(["SET", K.client(site), j.client_id]);
    return j.client_id;
  };

  const fresh = async (account: string): Promise<LqCredential> => {
    const c = await load(account);
    if (!c) throw new LqNotLinked("Liquid isn't connected.");
    if (c.ended) throw new LqNotLinked(SIGN_IN_ENDED);
    if (c.expiresAt === null || c.expiresAt - EARLY_MS > now()) return c;
    if (!c.refresh) {
      await save(account, { ...c, ended: true });
      throw new LqNotLinked(SIGN_IN_ENDED);
    }
    if (!(await d.redis.cmd(["SET", K.renewing(account), "1", "NX", "EX", 30]))) {
      await new Promise((r) => setTimeout(r, 1500));
      const again = await load(account);
      if (again && !again.ended && (again.expiresAt === null || again.expiresAt - EARLY_MS > now())) return again;
      throw new Error("Liquid's sign-in is being renewed. Try again in a moment.");
    }
    try {
      const t = await token({ grant_type: "refresh_token", refresh_token: c.refresh, client_id: c.client, resource: LQ_MCP_URL });
      if (!t.ok) {
        if (t.status >= 400 && t.status < 500) {
          await save(account, { ...c, ended: true });
          throw new LqNotLinked(SIGN_IN_ENDED);
        }
        throw new Error(`Liquid did not renew the sign-in (HTTP ${t.status}).`);
      }
      const next: LqCredential = { ...c, access: t.j!.access_token!, refresh: t.j!.refresh_token ?? c.refresh, expiresAt: expiry(t.j!.expires_in) };
      await save(account, next);
      return next;
    } finally {
      await d.redis.cmd(["DEL", K.renewing(account)]);
    }
  };

  return {
    /** Liquid's sign-in page for this Nomad account (one-use state, PKCE). */
    async start(account: Address, site: string): Promise<string> {
      const s = trim(site);
      const client = await clientId(s);
      const state = randomBytes(24).toString("base64url");
      const verifier = randomBytes(48).toString("base64url");
      const challenge = createHash("sha256").update(verifier).digest("base64url");
      await d.redis.cmd(["SET", K.state(state), seal(d.secret, { account: account.toLowerCase(), verifier, site: s, client }), "EX", SIGN_IN_TTL_S]);
      const u = new URL(LQ_AUTHORIZE_URL);
      const params = { response_type: "code", client_id: client, redirect_uri: lqRedirect(s), state, scope: LQ_SCOPES, code_challenge: challenge, code_challenge_method: "S256", resource: LQ_MCP_URL };
      for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
      return u.toString();
    },

    /** Finishes a sign-in: swaps the one-use code for the sign-in and keeps it encrypted. */
    async finish(state: string, code: string): Promise<{ account: string }> {
      const raw = (await d.redis.cmd(["GET", K.state(state)])) as string | null;
      const s = raw ? unseal<{ account: string; verifier: string; site: string; client: string }>(d.secret, raw) : null;
      if (!s) throw new Error("This sign-in expired. Start again from your account page.");
      await d.redis.cmd(["DEL", K.state(state)]);
      const t = await token({ grant_type: "authorization_code", code, redirect_uri: lqRedirect(s.site), client_id: s.client, code_verifier: s.verifier, resource: LQ_MCP_URL });
      if (!t.ok) throw new Error(`Liquid did not finish the sign-in (${t.j?.error_description ?? t.j?.error ?? `HTTP ${t.status}`}). Try again.`.slice(0, 200));
      await save(s.account, { access: t.j!.access_token!, refresh: t.j!.refresh_token ?? null, expiresAt: expiry(t.j!.expires_in), connectedAt: now(), site: s.site, client: s.client });
      return { account: s.account };
    },

    async status(account: string): Promise<LqStatus> {
      const c = await load(account);
      if (!c) return { linked: false, expired: false, connectedAt: null };
      const ranOut = c.expiresAt !== null && c.expiresAt <= now() && !c.refresh;
      return { linked: true, expired: !!c.ended || ranOut, connectedAt: c.connectedAt };
    },

    /** A session on Liquid's MCP server as this person. A sign-in Liquid has ended is marked, so the page asks again. */
    async session(account: string): Promise<LqSession> {
      let c = await fresh(account);
      const open = (cred: LqCredential) => mcpClient(LQ_MCP_URL, { headers: { authorization: `Bearer ${cred.access}` }, fetchImpl: f, timeoutMs: 25_000 });
      let mcp = open(c);
      let retried = false;
      const watch = async <T>(run: () => Promise<T>): Promise<T> => {
        try {
          return await run();
        } catch (e) {
          if (!/HTTP 401|invalid[_ ]token|unauthorized/i.test((e as Error).message)) throw e;
          if (!retried && c.refresh) {
            retried = true;
            await save(account, { ...c, expiresAt: 0 });
            c = await fresh(account);
            mcp = open(c);
            return watch(run);
          }
          await save(account, { ...c, ended: true });
          throw new LqNotLinked(SIGN_IN_ENDED);
        }
      };
      return { listTools: () => watch(() => mcp.listTools()), call: (name, args) => watch(() => mcp.call(name, args)) };
    },

    /** Forgets the sign-in. Liquid lists no revoke endpoint: the person can also remove Nomad in Liquid. */
    async unlink(account: string) {
      await d.redis.cmd(["DEL", K.cred(account)]);
      await d.redis.cmd(["SREM", K.linked, account.toLowerCase()]);
    }
  };
}
export type LiquidAccounts = ReturnType<typeof liquidAccounts>;
