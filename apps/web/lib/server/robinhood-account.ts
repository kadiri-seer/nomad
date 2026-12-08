/**
 * A person's Robinhood account (the brokerage, not Robinhood Chain), for one of their hosted agents to trade.
 *
 * Robinhood lets outside agents trade a dedicated, separately funded Agentic account through its Trading MCP
 * (agent.robinhood.com/mcp/trading). The person signs in on Robinhood's own page (OAuth with PKCE; Nomad registers
 * itself as a client and never sees their password); Robinhood gives back tokens that can read their accounts and place
 * orders in the Agentic account only. Nomad keeps those tokens encrypted with a key made from the runner's secret, renews
 * them before they lapse (each renewal token works once, so renewals take a lock), and forgets them when the person
 * disconnects. Orders an agent places go through Nomad's own limits first (lib/server/runner.ts).
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { concat, hexToBytes, keccak256, toHex, type Address, type Hex } from "viem";
import type { RedisLike } from "../redis";
import { mcpClient, type McpTool } from "./mcp";

export const RH_MCP_URL = "https://agent.robinhood.com/mcp/trading";
const REGISTER_URL = "https://agent.robinhood.com/oauth/trading/register";
const AUTHORIZE_URL = "https://robinhood.com/oauth";
const TOKEN_URL = "https://api.robinhood.com/oauth2/token/";
const SCOPE = "internal";
export const RH_CALLBACK_PATH = "/api/robinhood/callback";
/** How long a sign-in may take, from "Connect" to coming back. */
const SIGN_IN_TTL_S = 15 * 60;
/** Renew this long before the access token lapses (they last about six to eight days). */
const RENEW_BEFORE_MS = 36 * 3_600_000;
const LOCK_MS = 20_000;

const K = {
  client: (redirect: string) => `nomad:rh:client:${redirect}`,
  state: (s: string) => `nomad:rh:state:${s}`,
  cred: (account: string) => `nomad:rh:cred:${account.toLowerCase()}`,
  lock: (account: string) => `nomad:rh:lock:${account.toLowerCase()}`,
  linked: "nomad:rh:linked"
};

/** What Nomad keeps for one person, encrypted. */
export type RhCredential = {
  clientId: string;
  access: string;
  refresh: string;
  /** When the access token lapses (ms). */
  expiresAt: number;
  /** Their Agentic account's number (the only one orders can go to), when they have one. */
  accountNumber: string | null;
  connectedAt: number;
  /** Set when Robinhood refused a renewal: they need to connect again. */
  broken?: boolean;
};
export type RhStatus = { linked: boolean; agentic: boolean; broken: boolean; last4: string | null; connectedAt: number | null };

/** The account number's last four digits, for showing which account is connected. */
export const last4 = (n: string | null) => (n ? n.slice(-4) : null);

function keyOf(secret: Hex) {
  return Buffer.from(hexToBytes(keccak256(concat([secret, toHex("nomad-robinhood-tokens")]))));
}
export function seal(secret: Hex, value: unknown): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", keyOf(secret), iv);
  const body = Buffer.concat([c.update(JSON.stringify(value), "utf8"), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]).toString("base64");
}
export function unseal<T>(secret: Hex, sealed: string): T | null {
  try {
    const raw = Buffer.from(sealed, "base64");
    const d = createDecipheriv("aes-256-gcm", keyOf(secret), raw.subarray(0, 12));
    d.setAuthTag(raw.subarray(12, 28));
    return JSON.parse(Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString("utf8")) as T;
  } catch {
    return null;
  }
}

export class RhNotLinked extends Error {}

type Deps = { redis: RedisLike; secret: Hex; fetchImpl?: typeof fetch; now?: () => number; sleep?: (ms: number) => Promise<void> };

export function robinhoodAccounts(d: Deps) {
  const f = d.fetchImpl ?? fetch;
  const now = d.now ?? (() => Date.now());
  const sleep = d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  /** Nomad's client id with Robinhood for this callback address, registered once and kept. */
  async function clientId(redirect: string, fresh = false): Promise<string> {
    if (!fresh) {
      const kept = (await d.redis.cmd(["GET", K.client(redirect)])) as string | null;
      if (kept) return kept;
    }
    const r = await f(REGISTER_URL, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        client_name: "Nomad",
        client_uri: new URL(redirect).origin,
        redirect_uris: [redirect],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        application_type: "web",
        scope: SCOPE
      }),
      cache: "no-store"
    });
    const j = (await r.json().catch(() => ({}))) as { client_id?: unknown; error?: string; error_description?: string };
    if (!r.ok || typeof j.client_id !== "string") throw new Error(`Robinhood did not register Nomad (${j.error_description ?? j.error ?? `HTTP ${r.status}`}).`);
    await d.redis.cmd(["SET", K.client(redirect), j.client_id]);
    return j.client_id;
  }

  async function tokenGrant(form: Record<string, string>): Promise<{ status: number; body?: { access_token?: string; refresh_token?: string; expires_in?: number; error?: string } }> {
    const r = await f(TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams(form).toString(),
      cache: "no-store"
    });
    const body = (await r.json().catch(() => undefined)) as { access_token?: string; refresh_token?: string; expires_in?: number; error?: string } | undefined;
    return { status: r.status, body: r.ok ? body : undefined };
  }

  async function load(account: string): Promise<RhCredential | null> {
    const raw = (await d.redis.cmd(["GET", K.cred(account)])) as string | null;
    return raw ? unseal<RhCredential>(d.secret, raw) : null;
  }
  async function save(account: string, c: RhCredential) {
    await d.redis.cmd(["SET", K.cred(account), seal(d.secret, c)]);
    await d.redis.cmd(["SADD", K.linked, account.toLowerCase()]);
  }

  /** Renews the tokens (each renewal token works once, so only one renewal runs at a time per person). */
  async function renew(account: string, c: RhCredential): Promise<RhCredential> {
    const got = await d.redis.cmd(["SET", K.lock(account), "1", "PX", LOCK_MS, "NX"]);
    if (got !== "OK") {
      // Someone else is renewing: wait for what they save.
      for (let i = 0; i < 8; i++) {
        await sleep(1500);
        const next = await load(account);
        if (next && next.refresh !== c.refresh) return next;
      }
      throw new Error("Robinhood's sign-in is being renewed. Try again in a minute.");
    }
    try {
      const latest = (await load(account)) ?? c;
      if (latest.refresh !== c.refresh && latest.expiresAt - now() > RENEW_BEFORE_MS) return latest;
      const g = await tokenGrant({ grant_type: "refresh_token", refresh_token: latest.refresh, client_id: latest.clientId });
      if (!g.body?.access_token || !g.body.refresh_token) {
        if (g.status >= 400 && g.status < 500) {
          await save(account, { ...latest, broken: true });
          throw new RhNotLinked("Robinhood ended this sign-in. Connect Robinhood again on your account page.");
        }
        throw new Error(`Robinhood did not renew the sign-in (HTTP ${g.status}). It tries again next run.`);
      }
      const next: RhCredential = { ...latest, access: g.body.access_token, refresh: g.body.refresh_token, expiresAt: now() + (Number(g.body.expires_in) || 0) * 1000, broken: false };
      await save(account, next);
      return next;
    } finally {
      await d.redis.cmd(["DEL", K.lock(account)]).catch(() => undefined);
    }
  }

  async function fresh(account: string, force = false): Promise<RhCredential> {
    const c = await load(account);
    if (!c) throw new RhNotLinked("Connect Robinhood first, on your account page.");
    if (c.broken) throw new RhNotLinked("Robinhood ended this sign-in. Connect Robinhood again on your account page.");
    if (!force && c.expiresAt - now() > RENEW_BEFORE_MS) return c;
    return renew(account, c);
  }

  /** A session on Robinhood's Trading MCP as this person: tools/list and tools/call, renewing the sign-in when needed. */
  function sessionWith(account: string, first: RhCredential) {
    let cred = first;
    let client = mcpClient(RH_MCP_URL, { headers: { authorization: `Bearer ${cred.access}` }, fetchImpl: f, timeoutMs: 25_000 });
    const again = async <T>(op: () => Promise<T>): Promise<T> => {
      try {
        return await op();
      } catch (e) {
        if (!/HTTP 401|unauthori[sz]ed|invalid[_ ]token|expired/i.test((e as Error).message)) throw e;
        cred = await fresh(account, true);
        client = mcpClient(RH_MCP_URL, { headers: { authorization: `Bearer ${cred.access}` }, fetchImpl: f, timeoutMs: 25_000 });
        return op();
      }
    };
    return {
      get accountNumber() {
        return cred.accountNumber;
      },
      listTools: (): Promise<McpTool[]> => again(() => client.listTools()),
      call: (name: string, args: Record<string, unknown>): Promise<string> => again(() => client.call(name, args))
    };
  }

  return {
    /** Where Robinhood sends people back after they sign in. */
    redirectFor: (site: string) => `${site.replace(/\/$/, "")}${RH_CALLBACK_PATH}`,

    /**
     * Whether Robinhood takes Nomad as a client at this callback address (registering once and keeping it; a refusal
     * is remembered for ten minutes, so asking often doesn't ask Robinhood often).
     */
    async client(redirect: string): Promise<{ ok: true; clientId: string } | { ok: false; error: string }> {
      try {
        const kept = (await d.redis.cmd(["GET", K.client(redirect)])) as string | null;
        if (kept) return { ok: true, clientId: kept };
        const refused = (await d.redis.cmd(["GET", `${K.client(redirect)}:refused`])) as string | null;
        if (refused) return { ok: false, error: refused };
        return { ok: true, clientId: await clientId(redirect) };
      } catch (e) {
        const error = (e as Error).message.slice(0, 200);
        await d.redis.cmd(["SET", `${K.client(redirect)}:refused`, error, "EX", 600]).catch(() => undefined);
        return { ok: false, error };
      }
    },

    /** The Robinhood sign-in page for this Nomad account (a one-use state, PKCE). */
    async start(account: Address, redirect: string): Promise<string> {
      const id = await clientId(redirect);
      const state = randomBytes(24).toString("base64url");
      const verifier = randomBytes(48).toString("base64url");
      const challenge = createHash("sha256").update(verifier).digest("base64url");
      await d.redis.cmd(["SET", K.state(state), JSON.stringify({ account: account.toLowerCase(), verifier, redirect, clientId: id }), "EX", SIGN_IN_TTL_S]);
      const u = new URL(AUTHORIZE_URL);
      for (const [k, v] of Object.entries({ response_type: "code", client_id: id, redirect_uri: redirect, scope: SCOPE, state, code_challenge: challenge, code_challenge_method: "S256" })) u.searchParams.set(k, v);
      return u.toString();
    },

    /** Finishes a sign-in: swaps the code for tokens, finds their Agentic account, keeps it all encrypted. */
    async finish(state: string, code: string): Promise<{ account: string; agentic: boolean }> {
      const raw = (await d.redis.cmd(["GET", K.state(state)])) as string | null;
      if (!raw) throw new Error("This sign-in expired. Start again from your account page.");
      await d.redis.cmd(["DEL", K.state(state)]);
      const s = JSON.parse(raw) as { account: string; verifier: string; redirect: string; clientId: string };
      const g = await tokenGrant({ grant_type: "authorization_code", code, redirect_uri: s.redirect, client_id: s.clientId, code_verifier: s.verifier });
      if (!g.body?.access_token || !g.body.refresh_token) throw new Error(`Robinhood did not finish the sign-in (HTTP ${g.status}). Try again.`);
      const cred: RhCredential = {
        clientId: s.clientId,
        access: g.body.access_token,
        refresh: g.body.refresh_token,
        expiresAt: now() + (Number(g.body.expires_in) || 0) * 1000,
        accountNumber: null,
        connectedAt: now()
      };
      await save(s.account, cred);
      cred.accountNumber = await agenticAccount(sessionWith(s.account, cred)).catch(() => null);
      await save(s.account, cred);
      return { account: s.account, agentic: !!cred.accountNumber };
    },

    async status(account: string): Promise<RhStatus> {
      const c = await load(account);
      return { linked: !!c, agentic: !!c?.accountNumber, broken: !!c?.broken, last4: last4(c?.accountNumber ?? null), connectedAt: c?.connectedAt ?? null };
    },

    /** Forgets everything Nomad kept for this person. */
    async unlink(account: string) {
      await d.redis.cmd(["DEL", K.cred(account)]);
      await d.redis.cmd(["SREM", K.linked, account.toLowerCase()]);
    },

    /** A Trading MCP session as this person, with their Agentic account looked up again when it was missing. */
    async session(account: string) {
      const c = await fresh(account);
      const s = sessionWith(account, c);
      if (!c.accountNumber) {
        const n = await agenticAccount(s).catch(() => null);
        if (n) await save(account, { ...((await load(account)) ?? c), accountNumber: n });
        return { ...s, accountNumber: n };
      }
      return { listTools: s.listTools, call: s.call, accountNumber: c.accountNumber };
    },

    /** Keeps sign-ins alive between runs: renews the ones that lapse within a day and a half (a few per call). */
    async keepAlive(max = 5): Promise<number> {
      const all = ((await d.redis.cmd(["SMEMBERS", K.linked])) as string[] | null) ?? [];
      let renewed = 0;
      for (const account of all) {
        if (renewed >= max) break;
        const c = await load(account).catch(() => null);
        if (!c || c.broken || c.expiresAt - now() > RENEW_BEFORE_MS) continue;
        await renew(account, c).then(() => renewed++, () => undefined);
      }
      return renewed;
    }
  };
}
export type RobinhoodAccounts = ReturnType<typeof robinhoodAccounts>;
export type RhSession = { accountNumber: string | null; listTools(): Promise<McpTool[]>; call(name: string, args: Record<string, unknown>): Promise<string> };

/** The one account Robinhood lets agents trade (agentic_allowed), from get_accounts. */
export async function agenticAccount(s: { call(name: string, args: Record<string, unknown>): Promise<string> }): Promise<string | null> {
  const text = await s.call("get_accounts", {});
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    return null;
  }
  const list = (Array.isArray(j) ? j : ((j as { accounts?: unknown[]; results?: unknown[] })?.accounts ?? (j as { results?: unknown[] })?.results ?? [])) as Record<string, unknown>[];
  const a = list.find((x) => x && (x.agentic_allowed === true || x.agentic_allowed === "true"));
  const n = a?.account_number ?? a?.accountNumber ?? a?.number;
  return typeof n === "string" || typeof n === "number" ? String(n) : null;
}

export { robinhoodMessage, type RhAction } from "../robinhood/shared";
