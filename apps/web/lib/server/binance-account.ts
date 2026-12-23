/**
 * A person's Binance connection, for one of their hosted agents to trade spot in their Binance Agentic sub-account,
 * through Binance's agent server (Binance Agent OS, https://agent.binance.com/mcp/agentic).
 *
 * Sign-in is Binance's own (OAuth 2.1 with PKCE, read from https://agent.binance.com/.well-known/oauth-authorization-
 * server on Dec 21, 2026): Nomad identifies itself with a client metadata document it hosts (BN_CLIENT_PATH), so
 * Binance needs no registration. The person picks the permissions on Binance's own page. Binance gives no renewal
 * token, so a sign-in lasts until Binance ends it; then the person connects again, and Nomad says so on their account
 * page and in their agent's moves. Nomad keeps the sign-in encrypted and forgets it when they disconnect.
 *
 * Binance refuses requests from US servers, so the sign-in is finished, and every account call is made, from
 * Nomad's Stockholm route (app/api/binance/act); public market data comes from Binance's data mirror, which answers
 * anywhere.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { concat, hexToBytes, keccak256, toHex, type Address, type Hex } from "viem";
import type { RedisLike } from "../redis";
import { BN_MCP_URL } from "../binance/shared";
import { mcpClient, type McpTool } from "./mcp";

export const BN_AUTHORIZE_URL = "https://accounts.binance.com/agentic-oauth/authorize";
export const BN_TOKEN_URL = "https://accounts.binance.com/oauth-agentic/token";
export const BN_CALLBACK_PATH = "/api/binance/callback";
/** Nomad's client metadata document; its URL is Nomad's client id at Binance. */
export const BN_CLIENT_PATH = "/oauth/binance-client.json";
const SIGN_IN_TTL_S = 15 * 60;

const K = {
  cred: (account: string) => `nomad:bn:cred:${account.toLowerCase()}`,
  state: (state: string) => `nomad:bn:state:${state}`,
  linked: "nomad:bn:linked"
};

type BnCredential = { access: string; expiresAt: number | null; connectedAt: number; ended?: boolean };
export type BnStatus = { linked: boolean; expired: boolean; expiresAt: number | null; connectedAt: number | null };

export class BnNotLinked extends Error {}

export const bnClientId = (site: string) => `${site.replace(/\/$/, "")}${BN_CLIENT_PATH}`;
export const bnRedirect = (site: string) => `${site.replace(/\/$/, "")}${BN_CALLBACK_PATH}`;

/** The client metadata document Binance reads to know Nomad. */
export function bnClientDocument(site: string) {
  return {
    client_id: bnClientId(site),
    client_name: "Nomad",
    client_uri: site.replace(/\/$/, ""),
    logo_uri: `${site.replace(/\/$/, "")}/icon-192.png`,
    redirect_uris: [bnRedirect(site)],
    grant_types: ["authorization_code"],
    response_types: ["code"],
    token_endpoint_auth_method: "none"
  };
}

function keyOf(secret: Hex) {
  return Buffer.from(hexToBytes(keccak256(concat([secret, toHex("nomad-binance-tokens")]))));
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

export type BnSession = { listTools(): Promise<McpTool[]>; call(name: string, args: Record<string, unknown>): Promise<string> };

export function binanceAccounts(d: Deps) {
  const now = d.now ?? (() => Date.now());
  const f = d.fetchImpl ?? fetch;
  const load = async (account: string) => {
    const raw = (await d.redis.cmd(["GET", K.cred(account)])) as string | null;
    return raw ? unseal<BnCredential>(d.secret, raw) : null;
  };
  const save = async (account: string, c: BnCredential) => {
    await d.redis.cmd(["SET", K.cred(account), seal(d.secret, c)]);
    await d.redis.cmd(["SADD", K.linked, account.toLowerCase()]);
  };
  const ended = (c: BnCredential) => !!c.ended || (c.expiresAt !== null && c.expiresAt <= now());

  return {
    /** Binance's sign-in page for this Nomad account (one-use state, PKCE). */
    async start(account: Address, site: string): Promise<string> {
      const state = randomBytes(24).toString("base64url");
      const verifier = randomBytes(48).toString("base64url");
      const challenge = createHash("sha256").update(verifier).digest("base64url");
      await d.redis.cmd(["SET", K.state(state), seal(d.secret, { account: account.toLowerCase(), verifier, site }), "EX", SIGN_IN_TTL_S]);
      const u = new URL(BN_AUTHORIZE_URL);
      const params = { response_type: "code", client_id: bnClientId(site), redirect_uri: bnRedirect(site), state, code_challenge: challenge, code_challenge_method: "S256", resource: BN_MCP_URL };
      for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
      return u.toString();
    },

    /** Finishes a sign-in (from Stockholm): swaps the code for the sign-in and keeps it encrypted. */
    async finish(state: string, code: string): Promise<{ account: string }> {
      const raw = (await d.redis.cmd(["GET", K.state(state)])) as string | null;
      const s = raw ? unseal<{ account: string; verifier: string; site: string }>(d.secret, raw) : null;
      if (!s) throw new Error("This sign-in expired. Start again from your account page.");
      await d.redis.cmd(["DEL", K.state(state)]);
      const r = await f(BN_TOKEN_URL, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
        body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: bnRedirect(s.site), client_id: bnClientId(s.site), code_verifier: s.verifier, resource: BN_MCP_URL }).toString(),
        cache: "no-store",
        signal: AbortSignal.timeout(20_000)
      });
      const j = (await r.json().catch(() => null)) as { access_token?: string; expires_in?: number; error?: string; error_description?: string } | null;
      if (!r.ok || !j?.access_token) throw new Error(`Binance did not finish the sign-in (${j?.error_description ?? j?.error ?? `HTTP ${r.status}`}). Try again.`.slice(0, 200));
      const seconds = Number(j.expires_in);
      await save(s.account, { access: j.access_token, expiresAt: seconds > 0 ? now() + seconds * 1000 : null, connectedAt: now() });
      return { account: s.account };
    },

    async status(account: string): Promise<BnStatus> {
      const c = await load(account);
      if (!c) return { linked: false, expired: false, expiresAt: null, connectedAt: null };
      return { linked: true, expired: ended(c), expiresAt: c.expiresAt, connectedAt: c.connectedAt };
    },

    /** A session on Binance's agent server as this person. A sign-in Binance has ended is marked, so the page asks again. */
    async session(account: string): Promise<BnSession> {
      const c = await load(account);
      if (!c) throw new BnNotLinked("Binance isn't connected.");
      if (ended(c)) throw new BnNotLinked("The Binance sign-in has ended. Connect Binance again on the account page.");
      const client = mcpClient(BN_MCP_URL, { headers: { authorization: `Bearer ${c.access}` }, fetchImpl: f, timeoutMs: 25_000 });
      const watch = async <T>(p: Promise<T>): Promise<T> => {
        try {
          return await p;
        } catch (e) {
          if (/HTTP 401|unauthori[sz]ed|invalid[_ ]token|expired/i.test((e as Error).message)) {
            await save(account, { ...c, ended: true });
            throw new BnNotLinked("The Binance sign-in has ended. Connect Binance again on the account page.");
          }
          throw e;
        }
      };
      return { listTools: () => watch(client.listTools()), call: (name, args) => watch(client.call(name, args)) };
    },

    async unlink(account: string) {
      await d.redis.cmd(["DEL", K.cred(account)]);
      await d.redis.cmd(["SREM", K.linked, account.toLowerCase()]);
    }
  };
}
export type BinanceAccounts = ReturnType<typeof binanceAccounts>;
