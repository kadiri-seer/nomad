import { describe, expect, it } from "vitest";
import { MemoryRedis } from "../../apps/web/lib/redis";
import { nomadStats, recordSignIn } from "../../apps/web/lib/server/stats";
import { countSponsoredAccounts } from "../../apps/web/lib/server/sponsored-accounts";
import { statsLines } from "../../apps/web/lib/stats/shared";

const NOW = Date.parse("2026-12-19T21:00:00Z");
const H = 3_600_000;
const agent = (id: string, owner: string, o: Record<string, unknown> = {}) => JSON.stringify({ id, owner, template: "trader", status: "active", createdAt: NOW - 30 * 24 * H, ...o });

describe("Nomad's stats", () => {
  it("counts agents, creators and active accounts, with totals only", async () => {
    const r = new MemoryRedis();
    await r.cmd(["SET", "nomad:agent:1", agent("1", "0xAa", { lastRunAt: NOW - H, hires: { perDay: 2, maxUsd: "0.1" }, tgReceipts: [{}, {}] })]);
    await r.cmd(["SET", "nomad:agent:2", agent("2", "0xaa", { template: "researcher", status: "paused", createdAt: NOW - 2 * H })]);
    await r.cmd(["SET", "nomad:agent:3", agent("3", "0xbb", { createdAt: NOW - 3 * 24 * H, passport: { id: "9" } })]);
    await r.cmd(["LPUSH", "nomad:agent:1:moves", "{}"]);
    await r.cmd(["HSET", `nomad:credits:0x${"1".repeat(40)}`, "balance", "5"]);
    await r.cmd(["HSET", `nomad:credits:pending:0x${"1".repeat(40)}`, "x", "1"]);
    await r.cmd(["INCR", `nomad:free:0x${"1".repeat(40)}:2026-12-19`]);
    await r.cmd(["INCR", `nomad:free:0x${"2".repeat(40)}:2026-12-18`]);
    await r.cmd(["INCR", "nomad:free:user:did:privy:abc:2026-12-19"]);
    await r.cmd(["SADD", "nomad:tg:linked", "0x1"]);
    const s = await nomadStats(r, NOW);
    expect(s.agents).toMatchObject({ total: 3, active: 2, paused: 1, new24h: 1, new7d: 2, ran24h: 1, byKind: { trader: 2, researcher: 1 }, paidHelpOn: 1, onChainIdentity: 1, tensorGridJobsPaid: 2 });
    expect(s.creators).toEqual({ total: 2, new24h: 0, new7d: 1 });
    expect(s.accounts).toMatchObject({ usedCredits: 1, activeToday: 1, activeYesterday: 1, peopleToday: 1, telegramLinked: 1 });
    expect(JSON.stringify(s)).not.toMatch(/0x[0-9a-f]{6}|privy/i);
  });

  it("counts every account Nomad has seen once, plus people who signed in", async () => {
    const r = new MemoryRedis();
    const a = `0x${"a".repeat(40)}`;
    const b = `0x${"b".repeat(40)}`;
    const c = `0x${"c".repeat(40)}`;
    await r.cmd(["SET", "nomad:agent:1", agent("1", a)]);
    await r.cmd(["HSET", `nomad:credits:${a}`, "balance", "1"]);
    await r.cmd(["HSET", "nomad:bounty:b1:entries", b, "{}"]);
    await r.cmd(["SADD", "nomad:users:on-chain", c, a]);
    await recordSignIn(r, "did:privy:1", c.toUpperCase().replace("0X", "0x"), NOW - H);
    await recordSignIn(r, "did:privy:1", c, NOW);
    await recordSignIn(r, "did:privy:2", "", NOW - 10 * 24 * H);
    const s = await nomadStats(r, NOW);
    expect(s.users).toEqual({ total: 3, usedGasSponsorOnChain: 2, signedInSinceDec19: 2, signedInLast7d: 1 });
    expect(statsLines(s)[0]).toBe("Users: 3 accounts in total (2 have made an action on chain)");
  });

  it("reads the accounts Nomad's gas sponsor paid for, a page at a time, and remembers how far it got", async () => {
    const r = new MemoryRedis();
    const paymaster = `0x${"9".repeat(40)}`;
    const log = (sender: string, block: number) => ({ blockNumber: `0x${block.toString(16)}`, topics: ["0x49", "0xhash", `0x${"0".repeat(24)}${sender}`, `0x${"0".repeat(24)}${"9".repeat(40)}`] });
    const asked: string[] = [];
    const f = (async (url: string) => {
      asked.push(url);
      const from = Number(new URL(url).searchParams.get("fromBlock"));
      if (from === 0) return Response.json({ status: "1", result: Array.from({ length: 1000 }, (_, i) => log(i % 2 ? "a".repeat(40) : "b".repeat(40), 10 + Math.floor(i / 10))) });
      return Response.json({ status: "1", result: [log("c".repeat(40), 200)] });
    }) as typeof fetch;
    expect(await countSponsoredAccounts(r, { fetch: f, paymaster })).toEqual({ done: true });
    expect(new URL(asked[0]).searchParams.get("topic3")).toBe(`0x${"0".repeat(24)}${"9".repeat(40)}`);
    expect(await r.cmd(["SCARD", "nomad:users:on-chain"])).toBe(3);
    expect(await r.cmd(["GET", "nomad:users:on-chain:from"])).toBe("200");
  });
});
