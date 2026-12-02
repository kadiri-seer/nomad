import { describe, expect, it } from "vitest";
import { keccak256, toHex, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { MemoryRedis } from "../../apps/web/lib/redis";
import { agentStore } from "../../apps/web/lib/server/agents-store";
import { runAgent, type RunnerDeps } from "../../apps/web/lib/server/runner";
import {
  builderActive,
  candidates,
  HL_BUILDER,
  HL_FEE_TENTHS_BP,
  hlAgentAddress,
  hlAgentKey,
  hlLinkStatus,
  hlRun,
  MAX_HOLD_MS,
  parseDecision,
  ruleChoice,
  type HlApi,
  type HlMarket,
  type HlOrder,
  type HlRunIo,
  type HlState
} from "../../apps/web/lib/server/hyperliquid";
import { alertWorthy } from "../../apps/web/lib/server/telegram";
import { venueAction, type AgentRecord, type Move } from "../../apps/web/lib/agents/shared";

const SECRET = keccak256(toHex("test-secret"));
const USER = "0x5555555555555555555555555555555555555555" as Address;
const NOW = 1_800_000_000_000;

function agent(over: Partial<AgentRecord> = {}): AgentRecord {
  return {
    id: "7",
    name: "Scout",
    template: "trader",
    limits: { perTradeUsd: "0.30", tradesPerDay: 3 },
    runEveryHours: 6,
    status: "active",
    owner: "0x1111111111111111111111111111111111111111",
    signer: USER,
    account: "0x3333333333333333333333333333333333333333",
    salt: "1",
    deferredAction: "0x00",
    sessionAddress: "0x0000000000000000000000000000000000000000",
    sessionEntityId: 1,
    sessionDeadline: 2_000_000_000,
    packageHash: "0x00",
    mintTx: "0x00",
    createdAt: 0,
    venue: "hyperliquid",
    hlPerTradeUsd: "5",
    ...over
  };
}

const market = (over: Partial<HlMarket>): HlMarket => ({ asset: 0, coin: "BTC", szDecimals: 5, maxLeverage: 40, mark: 100_000, prevDay: 98_000, dayVolumeUsd: 2e9, funding: 0.00001, openInterest: 1e4, ...over });
const MARKETS = [
  market({}),
  market({ asset: 1, coin: "ETH", szDecimals: 4, maxLeverage: 25, mark: 4000, prevDay: 4200, dayVolumeUsd: 1e9 }),
  market({ asset: 2, coin: "TINY", szDecimals: 0, mark: 0.01, prevDay: 0.005, dayVolumeUsd: 1000 })
];

function fakeApi(over: { state?: HlState; builderState?: HlState; fee?: number; agents?: { address: string; name: string }[]; fill?: boolean } = {}) {
  const orders: { key: Hex; orders: HlOrder[]; grouping: string; builder?: { b: Address; f: number } }[] = [];
  const leverage: { asset: number; leverage: number }[] = [];
  const api: HlApi = {
    markets: async () => MARKETS,
    state: async (u) => (u.toLowerCase() === HL_BUILDER.toLowerCase() ? (over.builderState ?? { accountValue: 0, withdrawable: 0, positions: [] }) : (over.state ?? { accountValue: 50, withdrawable: 50, positions: [] })),
    agents: async () => over.agents ?? [],
    maxBuilderFee: async () => over.fee ?? 0,
    async order(key, os, grouping, builder) {
      orders.push({ key, orders: os, grouping, ...(builder ? { builder } : {}) });
      return os.map((o) => (o.trigger ? { resting: true as const } : over.fill === false ? { error: "Order could not immediately match" } : { filled: { size: Number(o.size), avgPx: Number(o.price) / (o.isBuy ? 1.01 : 0.99) } }));
    },
    async setLeverage(_k, asset, l) {
      leverage.push({ asset, leverage: l });
    },
    formatPrice: (px) => String(Number(px.toPrecision(5))),
    formatSize: (sz, d) => (Math.floor(sz * 10 ** d) / 10 ** d).toFixed(d)
  };
  return { api, orders, leverage };
}

function io(api: HlApi, over: Partial<HlRunIo> = {}) {
  const notes: { text: string; trade?: boolean; link?: string }[] = [];
  let opened: Record<string, number> = {};
  let used = 0;
  const v: HlRunIo = {
    api,
    secret: SECRET,
    now: NOW,
    user: USER,
    note: async (text, extra) => void notes.push({ text, ...extra }),
    ask: null,
    builderActive: async () => false,
    opened: { get: async () => ({ ...opened }), set: async (x) => void (opened = x) },
    trades: { used: 0, limit: 3, take: () => void used++ },
    ...over
  };
  return { v, notes, opened: () => opened, used: () => used };
}

describe("Hyperliquid keys and links", () => {
  it("keeps one trade-only key per account, from the runner's secret", () => {
    expect(hlAgentKey(SECRET, USER)).toBe(hlAgentKey(SECRET, USER.toLowerCase() as Address));
    expect(hlAgentKey(SECRET, USER)).not.toBe(hlAgentKey(SECRET, "0x6666666666666666666666666666666666666666"));
    expect(hlAgentAddress(SECRET, USER)).toBe(privateKeyToAccount(hlAgentKey(SECRET, USER)).address);
  });
  it("reads whether the key and the fee were approved", async () => {
    const agentAddr = hlAgentAddress(SECRET, USER);
    const none = await hlLinkStatus(fakeApi().api, SECRET, USER);
    expect(none).toMatchObject({ linked: false, builderApproved: false, agent: agentAddr, accountValue: 50 });
    const both = await hlLinkStatus(fakeApi({ agents: [{ address: agentAddr.toLowerCase(), name: "nomad" }], fee: HL_FEE_TENTHS_BP }).api, SECRET, USER);
    expect(both).toMatchObject({ linked: true, builderApproved: true });
  });
  it("turns the builder fee on only once the builder account holds 100 USDC, and caches the answer", async () => {
    let cached: boolean | null = null;
    const cache = { get: async () => cached, set: async (v: boolean) => void (cached = v) };
    expect(await builderActive(fakeApi({ builderState: { accountValue: 40, withdrawable: 40, positions: [] } }).api, cache)).toBe(false);
    expect(cached).toBe(false);
    cached = null;
    expect(await builderActive(fakeApi({ builderState: { accountValue: 100, withdrawable: 100, positions: [] } }).api, cache)).toBe(true);
  });
});

describe("choosing a market", () => {
  it("considers only liquid markets it doesn't already hold", () => {
    expect(candidates(MARKETS, []).map((m) => m.coin)).toEqual(["BTC", "ETH"]);
    expect(candidates(MARKETS, ["BTC"]).map((m) => m.coin)).toEqual(["ETH"]);
  });
  it("follows the strongest move unless funding makes that side expensive", () => {
    expect(ruleChoice(candidates(MARKETS, []))).toMatchObject({ coin: "ETH", side: "SHORT" });
    const costly = MARKETS.map((m) => (m.coin === "ETH" ? { ...m, funding: -0.0005 } : m));
    expect(ruleChoice(candidates(costly, []))).toMatchObject({ coin: "BTC", side: "LONG" });
    // A liquid coin up 74% in a day is a pump: it takes the steadier move instead.
    const pumped = [...MARKETS, market({ asset: 3, coin: "MEME", mark: 0.000513, prevDay: 0.000294, dayVolumeUsd: 3e7 })];
    expect(ruleChoice(candidates(pumped, []))).toMatchObject({ coin: "ETH" });
  });
  it("reads the AI's answer and refuses markets not offered", () => {
    const list = candidates(MARKETS, []);
    expect(parseDecision("ACTION: LONG\nCOIN: btc\nREASON: steady bid.", list)).toEqual({ side: "LONG", coin: "BTC", reason: "steady bid." });
    expect(parseDecision("ACTION: LONG\nCOIN: TINY\nREASON: x", list)).toBeNull();
    expect(parseDecision("buy everything", list)).toBeNull();
  });
});

describe("a Hyperliquid run", () => {
  it("opens one position at up to 3x, isolated, with a take-profit and stop-loss", async () => {
    const f = fakeApi();
    const r = io(f.api);
    await hlRun(agent(), r.v);
    expect(f.leverage).toEqual([{ asset: 1, leverage: 3 }]);
    expect(f.orders).toHaveLength(2);
    const [entry, exits] = f.orders;
    expect(entry.key).toBe(hlAgentKey(SECRET, USER));
    expect(entry.orders[0]).toMatchObject({ asset: 1, isBuy: false, reduceOnly: false });
    expect(Number(entry.orders[0].size) * 4000).toBeGreaterThanOrEqual(10);
    expect(Number(entry.orders[0].size) * 4000).toBeLessThanOrEqual(15);
    expect(exits.grouping).toBe("positionTpsl");
    expect(exits.orders.map((o) => o.trigger?.kind)).toEqual(["tp", "sl"]);
    expect(exits.orders.every((o) => o.reduceOnly && o.isBuy)).toBe(true);
    expect(entry.builder).toBeUndefined();
    expect(r.notes[0]).toMatchObject({ trade: true, link: `https://app.hyperliquid.xyz/explorer/address/${USER}` });
    expect(r.notes[0].text).toMatch(/^Opened a 3x short on ETH.*Take-profit at .* stop-loss at .*Its rule:/);
    expect(r.used()).toBe(1);
    expect(r.opened()).toEqual({ ETH: NOW });
  });
  it("adds Nomad's builder fee only when it is active and the person approved it", async () => {
    const f = fakeApi({ fee: HL_FEE_TENTHS_BP });
    await hlRun(agent(), io(f.api, { builderActive: async () => true }).v);
    expect(f.orders.every((o) => o.builder?.f === HL_FEE_TENTHS_BP && o.builder.b === HL_BUILDER)).toBe(true);
    const g = fakeApi({ fee: 0 });
    await hlRun(agent(), io(g.api, { builderActive: async () => true }).v);
    expect(g.orders.every((o) => !o.builder)).toBe(true);
  });
  it("follows its AI's choice when it answers", async () => {
    const f = fakeApi();
    const r = io(f.api, { ask: async () => "ACTION: LONG\nCOIN: BTC\nREASON: strength into the close." });
    await hlRun(agent(), r.v);
    expect(f.orders[0].orders[0]).toMatchObject({ asset: 0, isBuy: true });
    expect(r.notes[0].text).toMatch(/3x long on BTC.*Its AI: strength into the close\./);
  });
  it("closes a position held two days, even past the day's trades", async () => {
    const f = fakeApi({ state: { accountValue: 50, withdrawable: 40, positions: [{ coin: "BTC", size: 0.0001, entryPx: 99_000, unrealizedPnl: 0.1, marginUsed: 3.3, leverage: 3 }] } });
    const r = io(f.api, { trades: { used: 3, limit: 3, take: () => undefined } });
    await r.v.opened.set({ BTC: NOW - MAX_HOLD_MS - 1 });
    await hlRun(agent(), r.v);
    expect(f.orders[0].orders[0]).toMatchObject({ asset: 0, isBuy: false, reduceOnly: true, size: "0.00010" });
    expect(r.notes[0].text).toMatch(/^Closed its BTC long after two days/);
    expect(r.notes[1].text).toMatch(/^Held: today's trades are used up/);
    expect(r.opened()).toEqual({});
  });
  it("keeps one trade for an exit and starts the clock on positions it finds", async () => {
    const f = fakeApi({ state: { accountValue: 50, withdrawable: 40, positions: [{ coin: "BTC", size: 0.0001, entryPx: 99_000, unrealizedPnl: 0, marginUsed: 3.3, leverage: 3 }] } });
    const r = io(f.api, { trades: { used: 2, limit: 3, take: () => undefined } });
    await hlRun(agent(), r.v);
    expect(f.orders).toHaveLength(0);
    expect(r.notes[0].text).toMatch(/one is kept for closing BTC/);
    expect(r.opened()).toEqual({ BTC: NOW });
  });
  it("says what to change when a trade would be under Hyperliquid's $10 minimum, or the account is short", async () => {
    const small = io(fakeApi().api);
    await hlRun(agent({ hlPerTradeUsd: "2" }), small.v);
    expect(small.notes[0].text).toMatch(/smallest order is \$10.*at least \$3\.33/);
    const poor = io(fakeApi({ state: { accountValue: 1, withdrawable: 1, positions: [] } }).api);
    await hlRun(agent(), poor.v);
    expect(poor.notes[0].text).toMatch(/has \$1 free.*Add USDC/);
  });
  it("reports an entry Hyperliquid didn't fill, without placing exits or using a trade", async () => {
    const f = fakeApi({ fill: false });
    const r = io(f.api);
    await hlRun(agent(), r.v);
    expect(f.orders).toHaveLength(1);
    expect(r.notes[0].text).toMatch(/did not fill it: Order could not immediately match/);
    expect(r.used()).toBe(0);
    expect(r.notes[0].trade).toBeUndefined();
  });
});

describe("hosted runs and alerts", () => {
  it("send a Hyperliquid trade to Telegram", () => {
    expect(alertWorthy({ at: 1, text: "Opened", trade: true } as Move)).toBe(true);
    expect(alertWorthy({ at: 1, text: "Held: no" } as Move)).toBe(false);
  });
  it("signs a distinct message per venue and amount", () => {
    expect(venueAction("hyperliquid", "5")).toBe("trade on hyperliquid with 5 usd a trade");
    expect(venueAction("robinhood")).toBe("trade on robinhood chain");
  });
  it("trade on Hyperliquid instead of Robinhood Chain, and save the trade and when it opened", async () => {
    const redis = new MemoryRedis();
    const store = agentStore(redis);
    const f = fakeApi();
    const a = agent();
    await store.save(a);
    const d = {
      store,
      now: () => NOW,
      credits: { available: async () => 1_000_000n, charge: async () => true },
      balanceOf: async () => 0n,
      quote: async () => Promise.reject(new Error("no Robinhood Chain quote expected")),
      candidates: async () => Promise.reject(new Error("no Robinhood Chain candidates expected")),
      sender: async () => Promise.reject(new Error("no Robinhood Chain send expected")),
      ai: null,
      idlex: null,
      sleep: async () => undefined,
      hl: { api: async () => f.api, secret: SECRET }
    } as unknown as RunnerDeps;
    const lines = await runAgent(d, a);
    expect(lines.join("\n")).toMatch(/Opened a 3x short on ETH/);
    const moves = await store.moves(a.id, 5);
    expect(moves.some((m) => m.trade && m.link?.includes("hyperliquid"))).toBe(true);
    expect((await store.get(a.id))?.tradesToday).toBe(1);
    expect(await store.cacheGet<Record<string, number>>(`hl-opened:${a.id}`)).toEqual({ ETH: NOW });
  });
  it("hold, with a note, when Hyperliquid is off", async () => {
    const store = agentStore(new MemoryRedis());
    const a = agent();
    await store.save(a);
    const d = { store, now: () => NOW, credits: { available: async () => 1_000_000n, charge: async () => true }, balanceOf: async () => 0n, candidates: async () => [], ai: null, idlex: null, sleep: async () => undefined, hl: null } as unknown as RunnerDeps;
    expect((await runAgent(d, a)).join("\n")).toMatch(/Hyperliquid trading is not available/);
  });
});

describe("Nomad AI on Hyperliquid", async () => {
  const { nomadAiHlTick, nomadAiHlAddress, nomadAiHlKey, nomadAiHlMoves, NOMAD_AI_HL } = await import("../../apps/web/lib/server/nomad-ai-hl");
  const cacheOf = () => {
    const store = agentStore(new MemoryRedis());
    return store;
  };
  it("waits, without trading, until its account is funded", async () => {
    const cache = cacheOf();
    const f = fakeApi({ state: { accountValue: 0, withdrawable: 0, positions: [] } });
    expect(await nomadAiHlTick({ cache, api: f.api, secret: SECRET, now: NOW, ask: null })).toMatchObject({ ran: false, why: "not funded" });
    expect(f.orders).toHaveLength(0);
  });
  it("trades from its own key once funded: every 30 minutes for two hours, then every 6 hours", async () => {
    const cache = cacheOf();
    let state: HlState = { accountValue: 20, withdrawable: 20, positions: [] };
    const f = fakeApi();
    f.api.state = async (u) => {
      expect(u).toBe(nomadAiHlAddress(SECRET));
      return state;
    };
    const ran: number[] = [];
    for (let t = 0; t <= 8 * 3_600_000; t += 15 * 60_000) {
      const r = await nomadAiHlTick({ cache, api: f.api, secret: SECRET, now: NOW + t, ask: null });
      if (r.ran) ran.push(t / 60_000);
      // Each fill becomes an open position (so the next run picks another market).
      state = { ...state, positions: f.orders.filter((o) => !o.orders[0].trigger && !o.orders[0].reduceOnly).map((o, i) => ({ coin: ["ETH", "BTC", "X", "Y"][i] ?? "Z", size: 1, entryPx: 1, unrealizedPnl: 0, marginUsed: 4, leverage: 3 })) };
    }
    expect(ran).toEqual([0, 30, 60, 90, 120, 480]);
    expect(f.orders[0].key).toBe(nomadAiHlKey(SECRET));
    expect(f.orders[0].builder).toBeUndefined();
    const moves = await nomadAiHlMoves(cache);
    expect(moves.at(-1)?.text).toMatch(/funded with \$20\.00/);
    expect(moves.some((m) => m.trade && /Opened a 3x/.test(m.text))).toBe(true);
    expect(NOMAD_AI_HL.maxOpen).toBe(4);
  });
});
