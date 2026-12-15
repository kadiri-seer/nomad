/**
 * A creator's Raeto account, for their agents' AI. The creator signs in on Raeto's own page (OAuth 2.0 with PKCE;
 * Nomad registers itself as a client and never sees their wallet) and sets there how much Nomad may spend; Raeto gives
 * back a token that calls its models on their credits, up to that limit. Nomad keeps the token encrypted with a key
 * made from the runner's secret and forgets it when they disconnect. https://raeto.cc/developers
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { concat, hexToBytes, keccak256, toHex, type Address, type Hex } from "viem";
import type { RedisLike } from "../redis";
import { RAETO_API } from "../raeto/shared";

const REGISTER_URL = "https://api.raeto.cc/oauth/register";
const AUTHORIZE_URL = "https://raeto.cc/authorize";
const TOKEN_URL = "https://api.raeto.cc/oauth/token";
const SCOPE = "credits";
export const RAETO_CALLBACK_PATH = "/api/raeto/callback";
const SIGN_IN_TTL_S = 15 * 60;

const K = {
  client: (redirect: string) => `nomad:raeto:client:${redirect}`,
  state: (s: string) => `nomad:raeto:state:${s}`,
  cred: (account: string) => `nomad:raeto:cred:${account.toLowerCase()}`
};

export type RaetoCredential = { clientId: string; access: string; expiresAt: number | null; connectedAt: number; broken?: boolean };
export class RaetoNotLinked extends Error {}

function keyOf(secret: Hex) {
  return Buffer.from(hexToBytes(keccak256(concat([secret, toHex("nomad-raeto-tokens")]))));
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

/** A dollar balance from Raeto's /v1/me answer, under any of the names it might use. */
export function balanceIn(v: unknown, depth = 0): number | null {
  if (depth > 4 || !v || typeof v !== "object") return null;
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    if (/^(balance|balanceUsd|balance_usd|credits|creditsUsd|credits_usd|available|availableUsd|available_usd)$/.test(k)) {
      const n = Number(x);
      if (Number.isFinite(n)) return n;
    }
  }
  for (const x of Object.values(v as Record<string, unknown>)) {
    const n = balanceIn(x, depth + 1);
    if (n !== null) return n;
  }
  return null;
}

type Deps = { redis: RedisLike; secret: Hex; fetchImpl?: typeof fetch; now?: () => number };

export function raetoAccounts(d: Deps) {
  const f = d.fetchImpl ?? fetch;
  const now = d.now ?? (() => Date.now());

  async function clientId(redirect: string): Promise<string> {
    const kept = (await d.redis.cmd(["GET", K.client(redirect)])) as string | null;
    if (kept) return kept;
    const r = await f(REGISTER_URL, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ client_name: "Nomad", client_uri: new URL(redirect).origin, redirect_uris: [redirect], grant_types: ["authorization_code"], response_types: ["code"], token_endpoint_auth_method: "none", scope: SCOPE }),
      cache: "no-store"
    });
    const j = (await r.json().catch(() => ({}))) as { client_id?: unknown; error?: string; error_description?: string };
    if (!r.ok || typeof j.client_id !== "string") throw new Error(`Raeto did not register Nomad (${j.error_description ?? j.error ?? `HTTP ${r.status}`}).`);
    await d.redis.cmd(["SET", K.client(redirect), j.client_id]);
    return j.client_id;
  }
  async function load(account: string): Promise<RaetoCredential | null> {
    const raw = (await d.redis.cmd(["GET", K.cred(account)])) as string | null;
    return raw ? unseal<RaetoCredential>(d.secret, raw) : null;
  }
  const save = (account: string, c: RaetoCredential) => d.redis.cmd(["SET", K.cred(account), seal(d.secret, c)]);

  return {
    redirectFor: (site: string) => `${site.replace(/\/$/, "")}${RAETO_CALLBACK_PATH}`,

    /** Whether Raeto takes Nomad as a client at this callback address (registering once and keeping it). */
    async client(redirect: string): Promise<{ ok: true; clientId: string } | { ok: false; error: string }> {
      try {
        return { ok: true, clientId: await clientId(redirect) };
      } catch (e) {
        return { ok: false, error: (e as Error).message.slice(0, 200) };
      }
    },

    /** Raeto's sign-in page for this Nomad account (a one-use state, PKCE). */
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

    async finish(state: string, code: string): Promise<{ account: string }> {
      const raw = (await d.redis.cmd(["GET", K.state(state)])) as string | null;
      if (!raw) throw new Error("This sign-in expired. Start again from your account page.");
      await d.redis.cmd(["DEL", K.state(state)]);
      const s = JSON.parse(raw) as { account: string; verifier: string; redirect: string; clientId: string };
      const r = await f(TOKEN_URL, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
        body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: s.redirect, client_id: s.clientId, code_verifier: s.verifier }).toString(),
        cache: "no-store"
      });
      const j = (await r.json().catch(() => ({}))) as { access_token?: string; expires_in?: number };
      if (!r.ok || typeof j.access_token !== "string") throw new Error(`Raeto did not finish the sign-in (HTTP ${r.status}). Try again.`);
      await save(s.account, { clientId: s.clientId, access: j.access_token, expiresAt: j.expires_in ? now() + Number(j.expires_in) * 1000 : null, connectedAt: now() });
      return { account: s.account };
    },

    async status(account: string): Promise<{ linked: boolean; broken: boolean; balanceUsd: number | null }> {
      const c = await load(account);
      if (!c) return { linked: false, broken: false, balanceUsd: null };
      const broken = !!c.broken || (c.expiresAt !== null && c.expiresAt < now());
      if (broken) return { linked: true, broken: true, balanceUsd: null };
      const r = await f(`${RAETO_API}/me`, { headers: { authorization: `Bearer ${c.access}`, accept: "application/json" }, signal: AbortSignal.timeout(10_000), cache: "no-store" }).catch(() => null);
      if (r && r.status === 401) {
        await save(account, { ...c, broken: true });
        return { linked: true, broken: true, balanceUsd: null };
      }
      return { linked: true, broken: false, balanceUsd: r?.ok ? balanceIn(await r.json().catch(() => null)) : null };
    },

    /** The creator's Raeto token, for their agents' AI. */
    async token(account: string): Promise<string> {
      const c = await load(account);
      if (!c) throw new RaetoNotLinked("Raeto is not connected. Connect it on your account page.");
      if (c.broken || (c.expiresAt !== null && c.expiresAt < now())) throw new RaetoNotLinked("Raeto ended this sign-in. Connect Raeto again on your account page.");
      return c.access;
    },
    /** Raeto refused the token (401): it needs connecting again. */
    async markBroken(account: string) {
      const c = await load(account);
      if (c) await save(account, { ...c, broken: true });
    },
    async unlink(account: string) {
      await d.redis.cmd(["DEL", K.cred(account)]);
    }
  };
}
export type RaetoAccounts = ReturnType<typeof raetoAccounts>;
