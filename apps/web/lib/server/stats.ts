/**
 * Nomad's numbers, for the team only (POST /api/stats and the Telegram bot's /stats): users, agents and what they
 * use. Totals only: no address, name or id leaves here.
 *
 * Users: every Nomad account the site has seen anywhere in its store (credits, agents, bounty entries, Telegram,
 * Robinhood, Raeto, feedback, gasless actions), plus every account that ever had an action paid by Nomad's gas sponsor
 * on chain (USERS_ON_CHAIN, filled by countSponsoredAccounts), plus, since Dec 19, 2026, every person who opens their
 * account page signed in (SIGNED_IN, by Privy user, so it is people, not wallets).
 */
import type { RedisLike } from "../redis";
import type { AgentRecord } from "../agents/shared";

export const SIGNED_IN = "nomad:users:signed-in";
export const ACCOUNTS_SEEN = "nomad:users:accounts";
export const USERS_ON_CHAIN = "nomad:users:on-chain";
export const ON_CHAIN_FROM = "nomad:users:on-chain:from";

/** Records a person opening their account page signed in (first time only), and their account. */
export async function recordSignIn(redis: RedisLike, user: string, account: string, now: number) {
  await redis.cmd(["ZADD", SIGNED_IN, "NX", now, user]);
  if (/^0x[0-9a-fA-F]{40}$/.test(account)) await redis.cmd(["ZADD", ACCOUNTS_SEEN, "NX", now, account.toLowerCase()]);
}

/** Every Nomad account address the store knows about, lowercased. */
async function accountsKnown(redis: RedisLike): Promise<Set<string>> {
  const out = new Set<string>();
  const addr = (s: string | undefined) => {
    const m = s?.match(/0x[0-9a-fA-F]{40}/);
    if (m) out.add(m[0].toLowerCase());
  };
  const [credits, owners, free, raeto, fb, entries, links, tg, rh, cb, bnl, ibl, pbl, seen, chain] = await Promise.all([
    scan(redis, "nomad:credits:0x*"),
    scan(redis, "nomad:agents:owner:*"),
    scan(redis, "nomad:free:0x*"),
    scan(redis, "nomad:raeto:cred:*"),
    scan(redis, "nomad:fb:of:*"),
    scan(redis, "nomad:bounty:*:entries"),
    scan(redis, "nomad:bounty-links:*"),
    redis.cmd(["SMEMBERS", "nomad:tg:linked"]),
    redis.cmd(["SMEMBERS", "nomad:rh:linked"]),
    redis.cmd(["SMEMBERS", "nomad:cb:linked"]),
    redis.cmd(["SMEMBERS", "nomad:bn:linked"]),
    redis.cmd(["SMEMBERS", "nomad:ib:linked"]),
    redis.cmd(["SMEMBERS", "nomad:pb:linked"]),
    redis.cmd(["ZRANGEBYSCORE", ACCOUNTS_SEEN, "-inf", "+inf"]),
    redis.cmd(["SMEMBERS", USERS_ON_CHAIN])
  ]);
  for (const k of [...credits, ...owners, ...free, ...raeto, ...fb, ...links]) addr(k);
  for (const a of [...((tg as string[]) ?? []), ...((rh as string[]) ?? []), ...((cb as string[]) ?? []), ...((bnl as string[]) ?? []), ...((ibl as string[]) ?? []), ...((pbl as string[]) ?? []), ...((seen as string[]) ?? []), ...((chain as string[]) ?? [])]) addr(a);
  for (const k of entries) {
    const h = (await redis.cmd(["HGETALL", k])) as string[] | Record<string, string> | null;
    const fields = Array.isArray(h) ? h.filter((_, i) => i % 2 === 0) : Object.keys(h ?? {});
    for (const f of fields) addr(f);
  }
  return out;
}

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

export async function allAgentRecords(redis: RedisLike): Promise<AgentRecord[]> {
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
  const [known, onChain, signedIn, signedIn7d, all, creditKeys, today, yesterday, todayUsers, yesterdayUsers, telegram, robinhood, coinbase, binance, ibkr, publicCom, raeto, feedback] = await Promise.all([
    accountsKnown(redis),
    redis.cmd(["SCARD", USERS_ON_CHAIN]),
    redis.cmd(["ZCARD", SIGNED_IN]),
    redis.cmd(["ZRANGEBYSCORE", SIGNED_IN, now - 7 * DAY, "+inf"]),
    allAgentRecords(redis),
    scan(redis, "nomad:credits:0x*"),
    scan(redis, `nomad:free:0x*:${day(now)}`),
    scan(redis, `nomad:free:0x*:${day(now - DAY)}`),
    scan(redis, `nomad:free:user:*:${day(now)}`),
    scan(redis, `nomad:free:user:*:${day(now - DAY)}`),
    redis.cmd(["SCARD", "nomad:tg:linked"]),
    redis.cmd(["SCARD", "nomad:rh:linked"]),
    redis.cmd(["SCARD", "nomad:cb:linked"]),
    redis.cmd(["SCARD", "nomad:bn:linked"]),
    redis.cmd(["SCARD", "nomad:ib:linked"]),
    redis.cmd(["SCARD", "nomad:pb:linked"]),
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
  for (const a of all) known.add(a.owner.toLowerCase());
  return {
    at: new Date(now).toISOString(),
    users: {
      // Every Nomad account seen in the store or paid for by Nomad's gas sponsor on chain.
      total: known.size,
      usedGasSponsorOnChain: Number(onChain) || 0,
      // People who opened their account page signed in, counted since Dec 19, 2026.
      signedInSinceDec19: Number(signedIn) || 0,
      signedInLast7d: ((signedIn7d as string[] | null) ?? []).length
    },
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
      tradingCoinbase: count((a) => !!a.cbAccount),
      tradingBinance: count((a) => !!a.bnAccount),
      workingIbkr: count((a) => !!a.ibAccount),
      tradingPublic: count((a) => !!a.pbAccount),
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
      coinbaseLinked: Number(coinbase) || 0,
      binanceLinked: Number(binance) || 0,
      ibkrLinked: Number(ibkr) || 0,
      publicLinked: Number(publicCom) || 0,
      raetoLinked: raeto.length
    },
    feedbackThreads: Number(feedback) || 0
  };
}
export type NomadStats = Awaited<ReturnType<typeof nomadStats>>;
