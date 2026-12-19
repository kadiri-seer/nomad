import { describe, expect, it } from "vitest";
import type { Address } from "viem";
import { MemoryRedis } from "../../apps/web/lib/redis";
import { agentStore } from "../../apps/web/lib/server/agents-store";
import { alertMove, alertWorthy, chatOf, handleUpdate, newLinkCode, sendSummaries, unlinkAccount, webhookSecret, type BotDeps } from "../../apps/web/lib/server/telegram";
import type { AgentRecord } from "../../apps/web/lib/agents/shared";

const ACCOUNT = "0x1111111111111111111111111111111111111111" as Address;
const TOKEN = "0x2222222222222222222222222222222222222222" as Address;
const NOW = Date.parse("2026-12-02T10:00:00Z");

function agent(over: Partial<AgentRecord> = {}): AgentRecord {
  return {
    id: "a1",
    name: "Scout",
    template: "trader",
    limits: {} as AgentRecord["limits"],
    runEveryHours: 6,
    status: "active",
    owner: ACCOUNT,
    signer: ACCOUNT,
    account: "0x3333333333333333333333333333333333333333",
    salt: "1",
    deferredAction: "0x",
    sessionAddress: ACCOUNT,
    sessionEntityId: 1,
    sessionDeadline: 0,
    packageHash: "0x",
    mintTx: "0x",
    createdAt: NOW - 86_400_000,
    ...over
  } as AgentRecord;
}

function setup(over: Partial<BotDeps> = {}) {
  const redis = new MemoryRedis();
  const store = agentStore(redis);
  const sent: { chat: number; text: string }[] = [];
  const d: BotDeps = {
    redis,
    send: async (chat, text) => void sent.push({ chat, text }),
    now: () => NOW,
    site: "https://www.thenomad.website",
    username: "nomad_test_bot",
    limited: async () => false,
    agents: store,
    feedback: async (account, text) => `sent ${account.slice(0, 6)}: ${text}`,
    ask: async (a, q, record) => (record.includes("Bought HOOD") ? { text: `I bought HOOD because it passed. (${q})` } : { error: "no record" }),
    credits: async () => "$4.20",
    usdg: async () => 3.2,
    stoa: {
      listTokens: async () => [{ address: TOKEN, symbol: "HOOD", name: "Robinhood", decimals: 18 }],
      safetyCheck: async () => ({ verdict: "ok", buyTaxPct: 0, sellTaxPct: 0, buyOk: true, sellOk: true, notes: [] }),
      marketContext: async () => ({ market: { fearAndGreed: { value: 40, label: "Fear" }, ethUsd: 3000 }, tokens: [{ address: TOKEN, symbol: "HOOD", priceUsd: 101.5, liquidityUsd: 50_000, volume24hUsd: 12_000, change24hPct: 2.5, riskLabel: null }] }),
      stockTokens: async () => []
    },
    bounties: async () => [{ id: "b1", title: "Pay a Stoa service", state: "open", prize: { amount: "40", token: "USDG" }, places: 5, opens: "2026-11-30T15:00:00Z", closes: "2026-12-10T15:00:00Z" }],
    nomadAi: async () => [{ time: "2026-12-02T09:00:00Z", text: "Bought HOOD", kind: "trade", ok: true }],
    ...over
  };
  const say = (text: string, chat = 7, type = "private") => handleUpdate(d, { message: { text, chat: { id: chat, type } } });
  const last = () => sent[sent.length - 1]?.text ?? "";
  return { redis, store, sent, d, say, last };
}

describe("Telegram bot", () => {
  it("answers /stats only in a private chat linked to a team account", async () => {
    const t = setup({ stats: async () => ["Users: 3 accounts in total (2 have made an action on chain)"] });
    await t.say("/stats");
    expect(t.sent).toHaveLength(0);
    await t.say(`/start ${await newLinkCode(t.redis, ACCOUNT)}`);
    await t.say("/stats");
    expect(t.last()).not.toMatch(/Users:/);
    const team = setup({ stats: async () => ["Users: 3 accounts in total (2 have made an action on chain)"] });
    await team.say(`/start ${await newLinkCode(team.redis, "0x742e2cB0D250c22D71a1df00Cf9D2c40214544a4")}`);
    await team.say("/stats", 7, "group");
    expect(team.last()).not.toMatch(/Users:/);
    await team.say("/stats");
    expect(team.last()).toBe("Nomad stats\n\nUsers: 3 accounts in total (2 have made an action on chain)");
  });

  it("links a chat with a one-use code, and unlinks", async () => {
    const t = setup();
    await t.say("/agents");
    expect(t.last()).toMatch(/Link this chat/);
    const code = await newLinkCode(t.redis, ACCOUNT);
    await t.say(`/start ${code}`);
    expect(t.last()).toMatch(/Linked to Nomad account 0x1111/);
    expect(await chatOf(t.redis, ACCOUNT)).toBe("7");
    await t.say(`/start ${code}`, 8);
    expect(t.last()).toMatch(/expired or was already used/);
    await t.say("/unlink");
    expect(t.last()).toMatch(/Unlinked/);
    expect(await chatOf(t.redis, ACCOUNT)).toBeNull();
  });

  it("moves an account's alerts to the newest chat it links", async () => {
    const t = setup();
    await t.say(`/start ${await newLinkCode(t.redis, ACCOUNT)}`, 7);
    await t.say(`/start ${await newLinkCode(t.redis, ACCOUNT)}`, 9);
    expect(await chatOf(t.redis, ACCOUNT)).toBe("9");
    await t.say("/agents", 7);
    expect(t.last()).toMatch(/Link this chat/);
  });

  it("keeps agents out of groups and ignores other bots' commands", async () => {
    const t = setup();
    await t.say(`/start ${await newLinkCode(t.redis, ACCOUNT)}`);
    await t.say("/agents", -100, "group");
    expect(t.last()).toMatch(/only works in a private chat/);
    const before = t.sent.length;
    await t.say("/help@another_bot", -100, "group");
    expect(t.sent.length).toBe(before);
    await t.say("/bounties@nomad_test_bot", -100, "group");
    expect(t.last()).toMatch(/Pay a Stoa service\n40 USDG each for 5 winners. Closes 10 Dec, 15:00 UTC/);
  });

  it("lists, reports on and pauses a linked person's agents", async () => {
    const t = setup();
    await t.store.create(agent());
    await t.store.schedule("a1", NOW + 1000);
    await t.store.addMove("a1", { at: NOW - 3_600_000, text: "Markets were quiet.\nFull research here.", report: true });
    await t.say(`/start ${await newLinkCode(t.redis, ACCOUNT)}`);
    await t.say("/agents");
    expect(t.last()).toMatch(/1\. Scout  \(Trader, active, runs every 6 hours\)\n   Wallet: 3\.20 USDG\. Last move 1 hour ago\./);
    expect(t.last()).toMatch(/Credits: \$4\.20 available/);
    await t.say("/report sc");
    expect(t.last()).toMatch(/Scout, report from 1 hour ago:\n\nMarkets were quiet\.\nFull research here\./);
    await t.say("/pause 1");
    expect(t.last()).toMatch(/Scout is paused/);
    expect((await t.store.get("a1"))?.status).toBe("paused");
    expect(await t.store.due(NOW + 10_000, 10)).toEqual([]);
    await t.say("/pause scout");
    expect(t.last()).toMatch(/already paused/);
    await t.say("/moves nobody");
    expect(t.last()).toMatch(/None of your agents is called "nobody"/);
  });

  it("/ask remembers the conversation, sees the agent's strategy, and keeps what the creator tells it", async () => {
    const records: string[] = [];
    const t = setup({ ask: async (_a, q, record) => (records.push(record), { text: q.includes("prefer") ? "Understood.\nNOTE: prefers tokens with real users" : `Answer to ${q}` }) });
    await t.store.create(agent());
    await t.store.cacheSet("strategy:a1", "Buy tokens whose use is rising.", 3600);
    await t.say(`/start ${await newLinkCode(t.redis, ACCOUNT)}`);
    await t.say("/ask what is your plan?");
    expect(t.last()).toBe("Scout: Answer to what is your plan?");
    expect(records[0]).toContain("The strategy it wrote for itself: Buy tokens whose use is rising.");
    await t.say("/ask I prefer tokens people actually use");
    expect(t.last()).toBe("Scout: Understood.\n\n(Saved to its notes for its next runs.)");
    expect(records[1]).toMatch(/Creator: what is your plan\?\nYou: Answer to what is your plan\?/);
    expect((await t.store.notes("a1"))[0].text).toBe("My creator told me: prefers tokens with real users");
  });

  it("asks, shows holdings, runs, resumes and takes notes for a linked creator", async () => {
    const t = setup();
    await t.store.create(agent());
    await t.store.create(agent({ id: "a2", name: "My Scout", createdAt: NOW, account: "0x4444444444444444444444444444444444444444" }));
    await t.store.addMove("a1", { at: NOW - 60_000, text: "Bought HOOD for 0.30 USDG.", tx: "0xabc" });
    await t.store.setPosition("a1", { token: TOKEN, symbol: "HOOD", decimals: 18, amount: (3n * 10n ** 15n).toString(), costMicros: "300000", boughtAt: NOW - 60_000 });
    await t.say(`/start ${await newLinkCode(t.redis, ACCOUNT)}`);
    await t.say("/ask scout why HOOD?");
    expect(t.last()).toBe("Scout: I bought HOOD because it passed. (why HOOD?)");
    await t.say("/ask my scout why nothing?");
    expect(t.last()).toBe("no record");
    await t.say("/holdings 1");
    expect(t.last()).toMatch(/USDG: 3\.20\nHOOD: 0\.003, worth \$0\.3045 \(cost \$0\.3, \+1\.5% on its cost\), bought 1 min ago/);
    await t.say("/run 1");
    expect(t.last()).toMatch(/will run within 15 minutes/);
    expect(await t.store.due(NOW, 10)).toContain("a1");
    await t.say("/pause 1");
    await t.say("/run 1");
    expect(t.last()).toMatch(/is paused. Send \/resume Scout/);
    await t.say("/resume 1");
    expect(t.last()).toMatch(/running again/);
    expect((await t.store.get("a1"))?.status).toBe("active");
    await t.say("/tell scout avoid new tokens this week");
    expect(t.last()).toMatch(/will read that on its next run/);
    expect((await t.store.notes("a1"))[0].text).toBe("From my creator: avoid new tokens this week");
    await t.say("/tell scout my key is 0x" + "ab".repeat(32));
    expect(t.last()).toMatch(/didn't save it/);
  });

  it("sends a morning summary to linked accounts", async () => {
    const t = setup();
    await t.store.create(agent());
    await t.store.addMove("a1", { at: NOW - 3_600_000, text: "Bought HOOD.", tx: "0xabc" });
    await t.redis.cmd(["SET", "nomad:tg:bal:a1", "3"]);
    await t.say(`/start ${await newLinkCode(t.redis, ACCOUNT)}`);
    const out: string[] = [];
    const n = await sendSummaries({
      redis: t.redis,
      now: () => NOW,
      site: "https://www.thenomad.website",
      send: async (_c, text) => void out.push(text),
      agents: t.store,
      credits: async () => 0.3,
      usdg: async () => 3.2,
      closingSoon: async () => [{ title: "Pay a Stoa service", closes: "2026-12-03T15:00:00Z" }]
    });
    expect(n).toBe(1);
    expect(out[0]).toMatch(/Scout: 1 move, 1 with a transaction\. Wallet 3\.20 USDG \(\+0\.20 since yesterday\)\./);
    expect(out[0]).toMatch(/Credits: \$0\.30 available\.\nThat's running low/);
    expect(out[0]).toMatch(/Closing soon: "Pay a Stoa service" closes 3 Dec, 15:00 UTC/);
  });

  it("checks a token by symbol for anyone", async () => {
    const t = setup();
    await t.say("/check $hood", -5, "supergroup");
    expect(t.last()).toMatch(/^HOOD \(Robinhood\)\n0x2222/);
    expect(t.last()).toMatch(/Safety: No problems found\.\nBuy tax 0%, sell tax 0%\. Buying works, selling works\./);
    expect(t.last()).toMatch(/Price \$101\.5, \+2\.5% in 24 hours\./);
    expect(t.last()).toMatch(/Checked by Stoa\. Information only, not advice\./);
    await t.say("/check NOPE");
    expect(t.last()).toMatch(/couldn't find NOPE/);
  });

  it("alerts only on trades, reports and stopped runs, and only a linked creator", async () => {
    const redis = new MemoryRedis();
    const sent: string[] = [];
    const d = { redis, send: async (_c: string, text: string) => void sent.push(text), txUrl: (h: string) => `https://explorer/tx/${h}` };
    const a = { name: "Scout", owner: ACCOUNT };
    await alertMove(d, a, { at: NOW, text: "Bought HOOD for 0.30 USDG.", tx: "0xabc" });
    expect(sent).toEqual([]);
    await redis.cmd(["SET", `nomad:tg:chat:${ACCOUNT.toLowerCase()}`, "7"]);
    await alertMove(d, a, { at: NOW, text: "Looked at 3 tokens, none passed." });
    await alertMove(d, a, { at: NOW, text: "Bought HOOD for 0.30 USDG.", tx: "0xabc" });
    await alertMove(d, a, { at: NOW, text: "x".repeat(2000), report: true });
    await alertMove(d, a, { at: NOW, text: "This run stopped: out of credits." });
    expect(sent[0]).toBe("Scout: Bought HOOD for 0.30 USDG.\n\nhttps://explorer/tx/0xabc");
    expect(sent[1]).toMatch(/^Scout: x{800,}\.\.\.\n\nSend \/report Scout for all of it\.$/);
    expect(sent[2]).toBe("Scout: This run stopped: out of credits.");
    expect(sent.length).toBe(3);
    expect(alertWorthy({ at: 0, text: "Paused by its creator." })).toBe(false);
    await unlinkAccount(redis, ACCOUNT);
    await alertMove(d, a, { at: NOW, text: "Sold.", tx: "0xdef" });
    expect(sent.length).toBe(3);
  });

  it("sends feedback to the team from a linked private chat", async () => {
    const t = setup();
    await t.say("/feedback hello", -1, "group");
    expect(t.last()).toMatch(/only works in a private chat/);
    await t.say(`/start ${await newLinkCode(t.redis, ACCOUNT)}`);
    await t.say("/feedback");
    expect(t.last()).toMatch(/Write your question or feedback after the command/);
    await t.say("/feedback my agents only hold");
    expect(t.last()).toBe("sent 0x1111: my agents only hold");
  });

  it("makes a webhook secret Telegram accepts", () => {
    expect(webhookSecret("123:abc")).toMatch(/^[0-9a-f]{64}$/);
    expect(webhookSecret("123:abc")).toBe(webhookSecret("123:abc"));
    expect(webhookSecret("123:abd")).not.toBe(webhookSecret("123:abc"));
  });
});
