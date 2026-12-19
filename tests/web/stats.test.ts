import { describe, expect, it } from "vitest";
import { MemoryRedis } from "../../apps/web/lib/redis";
import { nomadStats } from "../../apps/web/lib/server/stats";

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
});
