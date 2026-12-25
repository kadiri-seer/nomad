/**
 * Pons on the server: a creator's Launch API key (kept encrypted), their agents' launch proposals, and launching an
 * approved one through Pons' Launch API (https://launchapi.ponsfamily.com, read from docs.ponsfamily.com on
 * Dec 25, 2026). The key belongs to the wallet the creator signed in to Pons with: that wallet is each launch's creator
 * fee recipient and holds its creator controls, and Pons pays the gas and the launch fee. Nomad launches only what the
 * creator approved, never buys at launch (the API does no dev buy), and never asks for or holds that wallet's key.
 * Pons has not reviewed this integration.
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { concat, getAddress, hexToBytes, keccak256, toHex, type Address, type Hex } from "viem";
import type { RedisLike } from "../redis";
import { checkToken, OWN_TOKEN_WAIT_H, PONS_API, PONS_PAIR, PROPOSAL_DAYS, WHY_MAX, type PonsProposal } from "../pons/shared";

const UA = "Nomad/1.0 (+https://www.thenomad.website)";
const DAY = 86_400_000;
const K = {
  key: (account: string) => `nomad:pons:key:${account.toLowerCase()}`,
  linked: "nomad:pons:linked",
  props: (account: string) => `nomad:pons:props:${account.toLowerCase()}`,
  prop: (id: string) => `nomad:pons:prop:${id}`,
  launched: (agentId: string) => `nomad:pons:launched:${agentId}`
};

export class PonsError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string | null = null,
    readonly retryAfter: number | null = null
  ) {
    super(message);
  }
}
export class PonsNotLinked extends Error {}

// ---- The Launch API ------------------------------------------------------------------------------------------------

export type PonsLimits = { next_launch_in_secs?: number; budget_remaining_usd?: number; budget_resets_in_secs?: number; wallet_launches_today?: number; wallet_spent_today_usd?: number };
export type PonsLaunch = { id: string; status: "queued" | "submitted" | "confirmed" | "failed" | "expired"; predicted_token?: string; token?: string; pool_id?: string; tx_hash?: string; poll_after_ms?: number; error?: { code?: string; message?: string } | null };
export type LaunchBody = { name: string; symbol: string; image_base64: string; pair_token: string; creator_tax_bps: number; buyback_enabled: boolean; socials?: { website?: string } };

const plain = (s: unknown, max = 200) => String(s ?? "").replace(/[\u0000-\u001f]/g, " ").slice(0, max);

export function ponsApi(key: string, fetchImpl: typeof fetch = fetch) {
  const call = async <T>(method: "GET" | "POST", path: string, body?: unknown, idem?: string): Promise<T> => {
    const r = await fetchImpl(`${PONS_API}${path}`, {
      method,
      headers: { authorization: `Bearer ${key}`, accept: "application/json", "user-agent": UA, ...(body ? { "content-type": "application/json" } : {}), ...(idem ? { "idempotency-key": idem } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      cache: "no-store",
      signal: AbortSignal.timeout(25_000)
    });
    const j = (await r.json().catch(() => null)) as (T & { error?: { code?: string; message?: string; retry_after?: number } }) | null;
    if (!r.ok) {
      const e = j?.error;
      throw new PonsError(e?.message ? `Pons: ${plain(e.message)}` : `Pons answered HTTP ${r.status}.`, r.status, e?.code ? plain(e.code, 40) : null, Number(e?.retry_after) || null);
    }
    if (!j) throw new PonsError("Pons sent an empty answer.", 502);
    return j;
  };
  return {
    limits: () => call<PonsLimits>("GET", "/v1/account/limits"),
    preview: (b: LaunchBody) => call<Record<string, unknown>>("POST", "/v1/launches/preview", b),
    launch: (b: LaunchBody, idem: string) => call<PonsLaunch>("POST", "/v1/launches", b, idem),
    status: (id: string) => call<PonsLaunch>("GET", `/v1/launches/${encodeURIComponent(id)}`)
  };
}
export type PonsApi = ReturnType<typeof ponsApi>;

// ---- Keys and proposals ------------------------------------------------------------------------------------------

function keyOf(secret: Hex) {
  return Buffer.from(hexToBytes(keccak256(concat([secret, toHex("nomad-pons-keys")]))));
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

type Stored = { key: string; connectedAt: number };
export type PonsStatusView = { linked: boolean; hint: string | null; connectedAt: number | null };
export type Launched = { token: Address; symbol: string; at: number; proposal: string };

type Deps = {
  redis: RedisLike;
  secret: Hex;
  fetchImpl?: typeof fetch;
  now?: () => number;
  api?: (key: string) => PonsApi;
  /** Called once per launch when it lands (the agent's move, Nomad's totals). */
  onLanded?: (p: PonsProposal) => Promise<void>;
};

export function ponsAccounts(d: Deps) {
  const now = d.now ?? (() => Date.now());
  const api = d.api ?? ((key: string) => ponsApi(key, d.fetchImpl));
  const load = async (account: string) => {
    const raw = (await d.redis.cmd(["GET", K.key(account)])) as string | null;
    return raw ? unseal<Stored>(d.secret, raw) : null;
  };
  const getProp = async (id: string) => {
    const raw = (await d.redis.cmd(["GET", K.prop(id)])) as string | null;
    return raw ? (JSON.parse(raw) as PonsProposal) : null;
  };
  const putProp = (p: PonsProposal) => d.redis.cmd(["SET", K.prop(p.id), JSON.stringify(p), "EX", 400 * 86_400]);

  const self = {
    /** Checks the key with Pons before keeping it: a key Pons refuses is not saved. */
    async link(account: string, key: string): Promise<PonsStatusView> {
      await api(key).limits();
      await d.redis.cmd(["SET", K.key(account), seal(d.secret, { key, connectedAt: now() } satisfies Stored)]);
      await d.redis.cmd(["SADD", K.linked, account.toLowerCase()]);
      return self.status(account);
    },
    async unlink(account: string) {
      await d.redis.cmd(["DEL", K.key(account)]);
      await d.redis.cmd(["SREM", K.linked, account.toLowerCase()]);
    },
    async status(account: string): Promise<PonsStatusView> {
      const s = await load(account);
      return s ? { linked: true, hint: s.key.slice(-4), connectedAt: s.connectedAt } : { linked: false, hint: null, connectedAt: null };
    },
    async api(account: string): Promise<PonsApi> {
      const s = await load(account);
      if (!s) throw new PonsNotLinked("Pons isn't connected.");
      return api(s.key);
    },

    get: getProp,
    save: putProp,
    /** Its creator's proposals, newest first; ones not decided in time lapse. */
    async proposals(account: string, n = 20): Promise<PonsProposal[]> {
      const ids = ((await d.redis.cmd(["LRANGE", K.props(account), 0, n - 1])) as string[] | null) ?? [];
      const out: PonsProposal[] = [];
      for (const id of ids) {
        const p = await getProp(id);
        if (!p) continue;
        if (p.status === "waiting" && now() - p.at > PROPOSAL_DAYS * DAY) {
          p.status = "lapsed";
          await putProp(p);
        }
        out.push(p);
      }
      return out;
    },
    /** How many launches this agent proposed in the last 7 days that were not declined, and whether one is waiting. */
    async recent(owner: string, agentId: string): Promise<{ week: number; waiting: PonsProposal | null }> {
      const all = (await self.proposals(owner, 30)).filter((p) => p.agentId === agentId);
      const week = all.filter((p) => now() - p.at < 7 * DAY && p.status !== "declined" && p.status !== "lapsed" && p.status !== "failed").length;
      return { week, waiting: all.find((p) => p.status === "waiting" || p.status === "launching") ?? null };
    },
    async propose(owner: Address, agent: { id: string; name: string; account: Address }, a: { name: unknown; symbol: unknown; why: unknown; website?: unknown }): Promise<PonsProposal> {
      const t = checkToken(a.name, a.symbol);
      if (!t.ok) throw new PonsError(t.why, 400);
      const why = plain(a.why, WHY_MAX).trim();
      if (!why) throw new PonsError("Say why this token should exist.", 400);
      const site = typeof a.website === "string" && /^https:\/\/[^\s"<>]{3,200}$/.test(a.website.trim()) ? a.website.trim() : undefined;
      const p: PonsProposal = { id: `pp_${randomBytes(8).toString("hex")}`, agentId: agent.id, agentName: agent.name, agentAccount: getAddress(agent.account), name: t.name, symbol: t.symbol, why, ...(site ? { website: site } : {}), at: now(), status: "waiting" };
      await putProp(p);
      await d.redis.cmd(["LPUSH", K.props(owner), p.id]);
      await d.redis.cmd(["LTRIM", K.props(owner), 0, 49]);
      return p;
    },
    /** Tokens this agent launched, newest first. */
    async launched(agentId: string): Promise<Launched[]> {
      const raw = ((await d.redis.cmd(["LRANGE", K.launched(agentId), 0, 49])) as string[] | null) ?? [];
      return raw.map((r) => JSON.parse(r) as Launched);
    },
    /** Tokens this agent launched that it may not buy yet. */
    async waitingToBuy(agentId: string): Promise<Set<string>> {
      return new Set((await self.launched(agentId)).filter((l) => now() - l.at < OWN_TOKEN_WAIT_H * 3_600_000).map((l) => l.token.toLowerCase()));
    },

    /**
     * Launches an approved proposal with its creator's key: a preview first (Pons refuses a name or picture it would
     * refuse at launch), then the launch, keyed to the proposal so a retry never launches twice, then a short wait for
     * it to land. A launch still on its way is checked again when the creator's page asks (refresh).
     */
    async launch(owner: Address, p: PonsProposal, logo: (p: PonsProposal) => Promise<string>, waitMs = 30_000): Promise<PonsProposal> {
      const pons = await self.api(owner);
      const body: LaunchBody = { name: p.name, symbol: p.symbol, image_base64: await logo(p), pair_token: PONS_PAIR, creator_tax_bps: 0, buyback_enabled: false, ...(p.website ? { socials: { website: p.website } } : {}) };
      await pons.preview(body);
      const l = await pons.launch(body, p.id);
      p.status = "launching";
      p.launchId = plain(l.id, 80);
      p.decidedAt = now();
      await putProp(p);
      const until = now() + waitMs;
      let next = p;
      while (next.status === "launching" && now() < until) {
        await new Promise((r) => setTimeout(r, Math.max(1500, Math.min(5000, Number(l.poll_after_ms) || 2000))));
        next = await self.refresh(owner, next);
      }
      return next;
    },
    /** Asks Pons where a launch on its way stands, and records it once it lands or fails. */
    async refresh(owner: Address, p: PonsProposal): Promise<PonsProposal> {
      if (p.status !== "launching" || !p.launchId) return p;
      const s = await (await self.api(owner)).status(p.launchId);
      if (s.status === "confirmed" && s.token && /^0x[0-9a-fA-F]{40}$/.test(s.token)) {
        p.status = "launched";
        p.token = getAddress(s.token);
        if (s.pool_id && /^0x[0-9a-fA-F]{64}$/.test(s.pool_id)) p.poolId = s.pool_id as Hex;
        if (s.tx_hash && /^0x[0-9a-fA-F]{64}$/.test(s.tx_hash)) p.tx = s.tx_hash as Hex;
        await putProp(p);
        if (!(await d.redis.cmd(["SET", `nomad:pons:landed:${p.id}`, "1", "NX", "EX", 400 * 86_400]))) return p;
        await d.redis.cmd(["LPUSH", K.launched(p.agentId), JSON.stringify({ token: p.token, symbol: p.symbol, at: now(), proposal: p.id } satisfies Launched)]);
        await d.redis.cmd(["LTRIM", K.launched(p.agentId), 0, 49]);
        await d.onLanded?.(p).catch(() => undefined);
      } else if (s.status === "failed" || s.status === "expired") {
        p.status = "failed";
        p.error = plain(s.error?.message ?? s.error?.code ?? `the launch ${s.status}`, 200);
        await putProp(p);
      }
      return p;
    }
  };
  return self;
}
export type PonsAccounts = ReturnType<typeof ponsAccounts>;
