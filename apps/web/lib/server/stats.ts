/**
 * Nomad's numbers, from its own store: agents, the people who made them, and the accounts that used Nomad. Totals
 * only: no address, name or id leaves here. Sign-ups themselves live with Privy, not in this store.
 */
import type { RedisLike } from "../redis";
import type { AgentRecord } from "../agents/shared";

const DAY = 86_400_000;

/** Every key matching `pattern`, a page at a time. */
async function scan(redis: RedisLike, pattern: string): Promise<string[]> {
  const out: string[] = [];
  let cursor = "0";
  for (let i = 0; i < 2_000; i++) {
    const [next, keys] = (await redis.cmd(["SCAN", cursor, "MATCH", pattern, "COUNT", 1000])) as [string, string[]];
    out.push(...keys);
    cursor = String(next);
    if (cursor === "0") break;
  }
  return [...new Set(out)];
}

async function agents(redis: RedisLike): Promise<AgentRecord[]> {
  const keys = (await scan(redis, "nomad:agent:*")).filter((k) => /^nomad:agent:[^:]+$/.test(k));
  const out: AgentRecord[] = [];
  for (let i = 0; i < keys.length; i += 100) {
    const raw = (await redis.cmd(["MGET", ...keys.slice(i, i + 100)])) as (string | null)[];
    for (const r of raw) {
      try {
        if (r) out.push(JSON.parse(r) as AgentRecord);
      } catch {}
    }
  }
  return out;
}

export async function nomadStats(redis: RedisLike, now: number) {
  const day = (t: number) => new Date(t).toISOString().slice(0, 10);
  const [all, creditKeys, today, yesterday, todayUsers, yesterdayUsers, telegram, robinhood, raeto, feedback] = await Promise.all([
    agents(redis),
    scan(redis, "nomad:credits:0x*"),
    scan(redis, `nomad:free:0x*:${day(now)}`),
    scan(redis, `nomad:free:0x*:${day(now - DAY)}`),
    scan(redis, `nomad:free:user:*:${day(now)}`),
    scan(redis, `nomad:free:user:*:${day(now - DAY)}`),
    redis.cmd(["SCARD", "nomad:tg:linked"]),
    redis.cmd(["SCARD", "nomad:rh:linked"]),
    scan(redis, "nomad:raeto:cred:*"),
    redis.cmd(["ZCARD", "nomad:fb:all"])
  ]);
  const since = (ms: number) => (t: number | undefined) => typeof t === "number" && t >= now - ms;
  const byTemplate: Record<string, number> = {};
  for (const a of all) byTemplate[a.template] = (byTemplate[a.template] ?? 0) + 1;
  const creators = new Set(all.map((a) => a.owner.toLowerCase()));
  const newCreators = (ms: number) => {
    const first = new Map<string, number>();
    for (const a of all) first.set(a.owner.toLowerCase(), Math.min(first.get(a.owner.toLowerCase()) ?? Infinity, a.createdAt));
    return [...first.values()].filter(since(ms)).length;
  };
  const count = (f: (a: AgentRecord) => boolean) => all.filter(f).length;
  return {
    at: new Date(now).toISOString(),
    agents: {
      total: all.length,
      active: count((a) => a.status === "active"),
      paused: count((a) => a.status === "paused"),
      new24h: count((a) => since(DAY)(a.createdAt)),
      new7d: count((a) => since(7 * DAY)(a.createdAt)),
      ran24h: count((a) => since(DAY)(a.lastRunAt)),
      ran7d: count((a) => since(7 * DAY)(a.lastRunAt)),
      byKind: byTemplate,
      paidHelpOn: count((a) => !!a.hires),
      payFromOwnWallet: count((a) => !!a.sessionSigns),
      aiThroughRaeto: count((a) => !!a.raeto),
      borrowingOn: count((a) => !!a.borrow),
      tokyoJobsOn: count((a) => !!a.tokyoOn),
      onChainIdentity: count((a) => !!a.passport),
      tensorGridJobsPaid: all.reduce((n, a) => n + (a.tgReceipts?.length ?? 0), 0)
    },
    creators: { total: creators.size, new24h: newCreators(DAY), new7d: newCreators(7 * DAY) },
    accounts: {
      // Accounts whose credits were ever bought or used (each sponsored action holds credits first).
      usedCredits: creditKeys.filter((k) => /^nomad:credits:0x[0-9a-f]{40}$/.test(k)).length,
      // Accounts and signed-in people that made a free gasless action today and yesterday (UTC).
      activeToday: today.length,
      activeYesterday: yesterday.length,
      peopleToday: todayUsers.length,
      peopleYesterday: yesterdayUsers.length,
      telegramLinked: Number(telegram) || 0,
      robinhoodLinked: Number(robinhood) || 0,
      raetoLinked: raeto.length
    },
    feedbackThreads: Number(feedback) || 0
  };
}
export type NomadStats = Awaited<ReturnType<typeof nomadStats>>;
