/**
 * Nomad Guard on Nomad Live: agents running anywhere (Claude Code, Codex, Cursor and others) whose people ran
 * `nomad guard live --name ...` report what Nomad Guard decided for each money action: the service, the tool,
 * allowed or refused, and the dollars when the guard could read them. Never arguments, addresses or keys.
 *
 * Reports are signed with the guard's own random secret, made on the person's computer when they opted in. They are
 * what the guard says it did, not checked on chain, and the page says so. Names and services are kept to a narrow
 * form so the page shows nothing else.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { RedisLike } from "../redis";

const K = {
  guard: (id: string) => `nomad:guard:${id}`,
  ids: "nomad:guard:ids",
  events: "nomad:guard:events",
  day: (id: string, day: string) => `nomad:guard:day:${id}:${day}`,
  count: (id: string, day: string) => `nomad:guard:reports:${id}:${day}`
};
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 ._-]{1,31}$/;
const ID_RE = /^g_[a-f0-9]{16}$/;
const MAX_REPORTS_A_DAY = 500;
/** Services the page names; anything else shows as Other. */
const SERVICES = new Set(["Oak", "Rushr", "QHooks", "Stoa", "Longbow", "Ostra", "Priors", "Hedgehood", "Zolva", "Tokyo Futuro", "Coinbase", "Binance", "Interactive Brokers", "Public", "Liquid", "Robinhood", "Virtuals", "Bull", "Zero Lux", "Autonomo", "Kudo", "Raeto", "Other"]);

export type GuardEvent = { id: string; name: string; at: number; service: string; tool: string; ok: boolean; usd: number | null };
export type GuardedAgent = { id: string; name: string; allowed: number; refused: number; usd: number; lastAt: number | null };

const day = (t: number) => new Date(t).toISOString().slice(0, 10);

export async function registerGuard(redis: RedisLike, name: unknown, secret: unknown): Promise<{ id: string } | { error: string }> {
  const n = String(name ?? "").replace(/\s+/g, " ").trim();
  if (!NAME_RE.test(n)) return { error: "Give a name of 2 to 32 letters, digits and spaces." };
  if (typeof secret !== "string" || !/^[a-f0-9]{64}$/.test(secret)) return { error: "The guard's secret is not in the expected form." };
  const id = `g_${randomBytes(8).toString("hex")}`;
  await redis.cmd(["HSET", K.guard(id), "name", n, "secret", secret, "at", String(Date.now())]);
  await redis.cmd(["SADD", K.ids, id]);
  return { id };
}

/** Checks one signed report and keeps it. */
export async function reportGuard(redis: RedisLike, raw: string, signature: string | null, now = Date.now()): Promise<{ ok: true } | { error: string; status: number }> {
  let r: { id?: unknown; at?: unknown; vendor?: unknown; tool?: unknown; ok?: unknown; usd?: unknown };
  try {
    r = JSON.parse(raw);
  } catch {
    return { error: "Not JSON.", status: 400 };
  }
  const id = String(r.id ?? "");
  if (!ID_RE.test(id)) return { error: "Unknown guard.", status: 404 };
  const g = (await redis.cmd(["HGETALL", K.guard(id)])) as string[] | Record<string, string> | null;
  const h: Record<string, string> = Array.isArray(g) ? Object.fromEntries(g.flatMap((v, i, a) => (i % 2 ? [] : [[v, a[i + 1]]]))) : (g ?? {});
  if (!h.secret) return { error: "Unknown guard.", status: 404 };
  const want = createHmac("sha256", h.secret).update(raw).digest();
  const got = Buffer.from(String(signature ?? ""), "hex");
  if (got.length !== want.length || !timingSafeEqual(got, want)) return { error: "The signature does not match.", status: 403 };
  const at = Number(r.at);
  if (!Number.isFinite(at) || Math.abs(now - at) > 10 * 60_000) return { error: "The report is too old.", status: 400 };
  const used = Number(await redis.cmd(["INCR", K.count(id, day(now))]));
  if (used === 1) await redis.cmd(["EXPIRE", K.count(id, day(now)), 3 * 86400]);
  if (used > MAX_REPORTS_A_DAY) return { error: "Too many reports today.", status: 429 };
  const service = typeof r.vendor === "string" && SERVICES.has(r.vendor) ? r.vendor : "Other";
  const tool = String(r.tool ?? "").replace(/[^\w.-]/g, "").slice(0, 48) || "tool";
  const usd = typeof r.usd === "number" && Number.isFinite(r.usd) && r.usd >= 0 && r.usd < 1e7 ? Math.round(r.usd * 100) / 100 : null;
  const ok = r.ok === true;
  const e: GuardEvent = { id, name: h.name, at, service, tool, ok, usd };
  await redis.cmd(["LPUSH", K.events, JSON.stringify(e)]);
  await redis.cmd(["LTRIM", K.events, 0, 199]);
  // Lifetime counts, which its Nomad Score reads.
  await redis.cmd(["HINCRBY", `nomad:guard:life:${id}`, ok ? "allowed" : "refused", 1]);
  await redis.cmd(["HSETNX", `nomad:guard:life:${id}`, "firstAt", String(at)]);
  const dk = K.day(id, day(now));
  await redis.cmd(["HINCRBY", dk, ok ? "allowed" : "refused", 1]);
  if (ok && usd) await redis.cmd(["HINCRBY", dk, "cents", Math.round(usd * 100)]);
  await redis.cmd(["HSET", dk, "lastAt", String(at)]);
  await redis.cmd(["EXPIRE", dk, 9 * 86400]);
  return { ok: true };
}

/** What Live shows: guarded agents active today, and the latest guarded actions. */
export async function guardedSnapshot(redis: RedisLike, now = Date.now()): Promise<{ agents: GuardedAgent[]; events: GuardEvent[] }> {
  const events = (((await redis.cmd(["LRANGE", K.events, 0, 39])) as string[] | null) ?? []).map((s) => JSON.parse(s) as GuardEvent);
  const ids = ((await redis.cmd(["SMEMBERS", K.ids])) as string[] | null) ?? [];
  const agents: GuardedAgent[] = [];
  for (const id of ids.slice(0, 200)) {
    const d = (await redis.cmd(["HGETALL", K.day(id, day(now))])) as string[] | Record<string, string> | null;
    const h: Record<string, string> = Array.isArray(d) ? Object.fromEntries(d.flatMap((v, i, a) => (i % 2 ? [] : [[v, a[i + 1]]]))) : (d ?? {});
    if (!h.lastAt) continue;
    const name = (await redis.cmd(["HGET", K.guard(id), "name"])) as string | null;
    agents.push({ id, name: name ?? "Guarded agent", allowed: Number(h.allowed) || 0, refused: Number(h.refused) || 0, usd: (Number(h.cents) || 0) / 100, lastAt: Number(h.lastAt) || null });
  }
  agents.sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0));
  return { agents: agents.slice(0, 30), events };
}
