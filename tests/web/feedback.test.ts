import { describe, expect, it } from "vitest";
import { MemoryRedis } from "../../apps/web/lib/redis";
import { feedback, FEEDBACK_PER_DAY } from "../../apps/web/lib/server/feedback";

const A = "0x1111111111111111111111111111111111111111";
const B = "0x2222222222222222222222222222222222222222";
const TEAM = "0x9999999999999999999999999999999999999999";

function setup() {
  const redis = new MemoryRedis();
  let now = Date.parse("2026-12-02T10:00:00Z");
  const told: { to: string; text: string }[] = [];
  const f = feedback({ redis, now: () => now, team: [TEAM], notify: async (to, text) => void told.push({ to, text }) });
  return { f, told, tick: () => (now += 60_000) };
}

describe("questions and feedback", () => {
  it("sends, tells the team, answers and tells the person", async () => {
    const t = setup();
    const th = await t.f.send(A, "  My agents only hold. Am I doing something wrong?  ");
    expect(th.posts[0].text).toBe("My agents only hold. Am I doing something wrong?");
    expect(t.told[0]).toMatchObject({ to: TEAM });
    expect(t.told[0].text).toMatch(/^New message from 0x1111\.\.\.1111\nsent from the site\n\nMy agents only hold[\s\S]*\n\nAnswer: https:\/\/www\.thenomad\.website\/account#feedback$/);
    t.tick();
    await t.f.answer(th.id, "They now act every run.");
    expect(t.told[1]).toEqual({ to: A, text: expect.stringMatching(/^The Nomad team answered your message:\n\nThey now act every run\./) });
    const mine = await t.f.mine(A);
    expect(mine[0].status).toBe("answered");
    expect(mine[0].posts.map((p) => p.by)).toEqual(["you", "team"]);
    t.tick();
    await t.f.reply(A, th.id, "Thanks, it works.");
    expect((await t.f.mine(A))[0].status).toBe("open");
    expect(t.told[2].text).toMatch(/^0x1111\.\.\.1111 replied/);
  });

  it("keeps threads private to their account, with open ones first for the team", async () => {
    const t = setup();
    const a = await t.f.send(A, "first");
    t.tick();
    const b = await t.f.send(B, "second");
    await expect(t.f.reply(B, a.id, "not mine")).rejects.toThrow(/isn't yours/);
    expect((await t.f.mine(A)).map((x) => x.id)).toEqual([a.id]);
    t.tick();
    await t.f.answer(b.id, "done");
    expect((await t.f.inbox()).map((x) => x.id)).toEqual([a.id, b.id]);
    await t.f.close(a.id);
    expect((await t.f.inbox())[1].status).toBe("closed");
  });

  it("refuses empty, long, secret-looking and too many messages", async () => {
    const t = setup();
    await expect(t.f.send(A, "   ")).rejects.toThrow(/Write your message/);
    await expect(t.f.send(A, "x".repeat(2001))).rejects.toThrow(/under 2000/);
    await expect(t.f.send(A, `my key 0x${"ab".repeat(32)}`)).rejects.toThrow(/key or password/);
    for (let i = 0; i < FEEDBACK_PER_DAY; i++) await t.f.send(A, `m${i}`);
    await expect(t.f.send(A, "one more")).rejects.toThrow(/messages today/);
  });
});
