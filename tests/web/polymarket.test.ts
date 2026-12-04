import { describe, expect, it } from "vitest";
import { createHmac } from "node:crypto";
import { keccak256, toHex, type Address, type Hex } from "viem";
import { MemoryRedis } from "../../apps/web/lib/redis";
import { agentStore } from "../../apps/web/lib/server/agents-store";
import { runAgent, type RunnerDeps } from "../../apps/web/lib/server/runner";
import {
  actSignature,
  builderHeaders,
  pmCandidates,
  pmParseDecision,
  pmRuleChoice,
  pmRun,
  pmSessionAddress,
  pmSessionKey,
  readMarket,
  remotePmApi,
  type PmApi,
  type PmMarket,
  type PmPosition
} from "../../apps/web/lib/server/polymarket";
import { pmLinkMessage } from "../../apps/web/lib/polymarket/shared";
import { venueAction, type AgentRecord } from "../../apps/web/lib/agents/shared";

const SECRET = keccak256(toHex("test-secret"));
const SIGNER = "0x5555555555555555555555555555555555555555" as Address;
const WALLET = "0x6666666666666666666666666666666666666666" as Address;
const NOW = Date.parse("2026-12-04T10:00:00Z");
const day = 86_400_000;

const market = (over: Partial<PmMarket> & { yes?: number }): PmMarket => {
  const yes = over.yes ?? 0.6;
  return {
    id: "1",
    question: "Will BTC close above $100k on Friday?",
    slug: "btc-100k-friday",
    endsAt: NOW + 3 * day,
    dayVolumeUsd: 2e6,
    liquidityUsd: 5e5,
    outcomes: [
      { name: "Yes", price: yes, assetId: "111" },
      { name: "No", price: Number((1 - yes).toFixed(3)), assetId: "222" }
    ],
    open: true,
    ...over
  };
};
const MARKETS = [
  market({}),
  market({ id: "2", question: "Fed cut in December?", slug: "fed", yes: 0.03, outcomes: undefined as never }),
  market({ id: "3", question: "Far away", slug: "far", endsAt: NOW + 40 * day }),
  market({ id: "4", question: "Ending now", slug: "now", endsAt: NOW + 30 * 60_000 }),
  market({ id: "5", question: "Thin", slug: "thin", dayVolumeUsd: 1000 })
].map((m) => (m.outcomes ? m : { ...m, outcomes: [{ name: "Yes", price: 0.03, assetId: "333" }, { name: "No", price: 0.97, assetId: "444" }] }));

function fakeApi(over: { positions?: PmPosition[]; cash?: number; fill?: boolean } = {}) {
  const orders: { side: "buy" | "sell"; assetId: string; amount: number; price: number }[] = [];
  const api: PmApi = {
    markets: async () => MARKETS,
    positions: async () => over.positions ?? [],
    cash: async () => over.cash ?? 20,
    async buy(_k, _w, assetId, amountUsd, maxPrice) {
      orders.push({ side: "buy", assetId, amount: amountUsd, price: maxPrice });
      return over.fill === false ? { ok: false, error: "no match" } : { ok: true, spentUsd: amountUsd, shares: amountUsd / (maxPrice - 0.03) };
    },
    async sell(_k, _w, assetId, shares, minPrice) {
      orders.push({ side: "sell", assetId, amount: shares, price: minPrice });
      return { ok: true, spentUsd: shares * (minPrice + 0.03), shares };
    }
  };
  return { api, orders };
}
const agent = (over: Partial<AgentRecord> = {}) =>
  ({ id: "7", name: "Oracle", template: "trader", limits: { perTradeUsd: "0.30", tradesPerDay: 3 }, runEveryHours: 6, status: "active", owner: "0x1111111111111111111111111111111111111111", signer: SIGNER, account: "0x3333333333333333333333333333333333333333", salt: "1", deferredAction: "0x", sessionAddress: SIGNER, sessionEntityId: 1, sessionDeadline: 2_000_000_000, packageHash: "0x", mintTx: "0x", createdAt: 0, venue: "polymarket", pmPerTradeUsd: "5", ...over }) as AgentRecord;
const io = (api: PmApi, over: object = {}) => ({ api, key: "0x" as Hex, wallet: WALLET, now: NOW, perTradeUsd: 5, ask: null, trades: { used: 0, limit: 3 }, ...over });

describe("Polymarket keys and signatures", () => {
  it("keeps one session key per person, from the runner's secret", () => {
    expect(pmSessionKey(SECRET, SIGNER)).toBe(pmSessionKey(SECRET, SIGNER.toLowerCase() as Address));
    expect(pmSessionAddress(SECRET, SIGNER)).not.toBe(pmSessionAddress(SECRET, WALLET));
  });
  it("signs relayer requests the way Polymarket's builder keys do", () => {
    const secret = Buffer.from("builder-secret-bytes").toString("base64");
    const h = builderHeaders({ key: "k", secret, passphrase: "p" }, { method: "POST", path: "/submit", body: '{"a":1}' }, 1_700_000_000);
    const want = createHmac("sha256", Buffer.from(secret, "base64")).update('1700000000POST/submit{"a":1}').digest("base64").replace(/\+/g, "-").replace(/\//g, "_");
    expect(h).toEqual({ POLY_BUILDER_API_KEY: "k", POLY_BUILDER_PASSPHRASE: "p", POLY_BUILDER_SIGNATURE: want, POLY_BUILDER_TIMESTAMP: "1700000000" });
  });
  it("binds the runner's executor calls to its secret, and the link and venue messages to what was signed", () => {
    expect(actSignature(SECRET, "{}")).not.toBe(actSignature(keccak256(toHex("other")), "{}"));
    expect(pmLinkMessage(WALLET, SIGNER, 1)).toBe(`Nomad: Polymarket wallet ${WALLET.toLowerCase()} for ${SIGNER.toLowerCase()} at 1`);
    expect(venueAction("polymarket", "5")).toBe("bet on polymarket with 5 usd a bet");
  });
});

describe("choosing a bet", () => {
  it("reads Gamma's markets, with their JSON-in-a-string fields", () => {
    const m = readMarket({ id: 9, question: "Q?", slug: "q", endDate: "2026-12-09T23:59:00Z", outcomes: '["Yes","No"]', outcomePrices: '["0.4","0.6"]', clobTokenIds: '["1","2"]', volume24hr: 5, liquidityNum: 6, acceptingOrders: true, enableOrderBook: true, active: true, closed: false });
    expect(m).toMatchObject({ id: "9", open: true, outcomes: [{ name: "Yes", price: 0.4, assetId: "1" }, { name: "No", price: 0.6, assetId: "2" }] });
    expect(readMarket({ outcomes: '["A","B","C"]', outcomePrices: "[]", clobTokenIds: "[]", endDate: "x" })).toBeNull();
  });
  it("considers open, traded markets ending in 2 hours to 2 weeks, with no side near certain", () => {
    expect(pmCandidates(MARKETS, NOW).map((m) => m.id)).toEqual(["1"]);
    expect(pmCandidates(MARKETS, NOW, ["111"])).toEqual([]);
  });
  it("backs the market's favourite between 55 and 85 cents when no AI answers", () => {
    expect(pmRuleChoice([market({ yes: 0.6 })])).toMatchObject({ outcome: { name: "Yes" } });
    expect(pmRuleChoice([market({ yes: 0.3 })])).toMatchObject({ outcome: { name: "No" } });
    expect(pmRuleChoice([market({ yes: 0.5 })])).toBeNull();
  });
  it("reads the AI's answer and refuses markets or outcomes not listed", () => {
    const list = [market({})];
    expect(pmParseDecision('MARKET: 1\nOUTCOME: "no"\nREASON: overpriced.', list)).toMatchObject({ outcome: { name: "No" }, reason: "overpriced." });
    expect(pmParseDecision("MARKET: 2\nOUTCOME: Yes\nREASON: x", list)).toBeNull();
    expect(pmParseDecision("MARKET: 1\nOUTCOME: Maybe\nREASON: x", list)).toBeNull();
  });
});

describe("a Polymarket run", () => {
  it("bets its amount on one outcome, within a few cents of the price", async () => {
    const f = fakeApi();
    const r = await pmRun(agent(), io(f.api));
    expect(f.orders).toEqual([{ side: "buy", assetId: "111", amount: 5, price: 0.63 }]);
    expect(r.took).toBe(1);
    expect(r.notes[0]).toMatchObject({ trade: true, link: "https://polymarket.com/market/btc-100k-friday" });
    expect(r.notes[0].text).toMatch(/^Bet \$5 on "Yes" in "Will BTC close above \$100k on Friday\?" at about 60¢ a share.*Its rule:/);
  });
  it("follows its AI when it answers", async () => {
    const f = fakeApi();
    const r = await pmRun(agent(), io(f.api, { ask: async () => "MARKET: 1\nOUTCOME: No\nREASON: priced too high." }));
    expect(f.orders[0]).toMatchObject({ assetId: "222" });
    expect(r.notes[0].text).toMatch(/Its AI: priced too high\./);
  });
  it("sells at its target, after losing half, or near the end, even past the day's trades", async () => {
    const pos = (over: Partial<PmPosition>): PmPosition => ({ assetId: "a", title: "T", outcome: "Yes", size: 10, avgPrice: 0.5, curPrice: 0.6, valueUsd: 6, endsAt: NOW + day, redeemable: false, ...over });
    const f = fakeApi({ positions: [pos({ assetId: "win", curPrice: 0.96 }), pos({ assetId: "lose", curPrice: 0.2 }), pos({ assetId: "late", endsAt: NOW + 3_600_000 }), pos({ assetId: "keep" })] });
    const r = await pmRun(agent(), io(f.api, { trades: { used: 3, limit: 3 } }));
    expect(f.orders.map((o) => `${o.side}:${o.assetId}`)).toEqual(["sell:win", "sell:lose", "sell:late"]);
    expect(r.notes[0].text).toMatch(/because it reached 96¢/);
    expect(r.notes[1].text).toMatch(/because it fell to 20¢ from 50¢/);
    expect(r.notes[2].text).toMatch(/its market ends within two hours/);
    expect(r.notes.at(-1)?.text).toMatch(/^Held: today's trades are used up/);
  });
  it("says what's missing when the wallet is short, and reports an unfilled bet without counting it", async () => {
    const poor = await pmRun(agent(), io(fakeApi({ cash: 1 }).api));
    expect(poor.notes[0].text).toMatch(/has \$1 to bet with.*Add USDC/);
    const none = fakeApi({ fill: false });
    const r = await pmRun(agent(), io(none.api));
    expect(r.took).toBe(0);
    expect(r.notes[0].text).toMatch(/did not fill it: no match/);
  });
  it("sends orders, and the balance, through the executor and reads the rest directly", async () => {
    const ops: unknown[] = [];
    const api = remotePmApi({ markets: async () => MARKETS, positions: async () => [] }, async (op) => (ops.push(op), op.op === "cash" ? 12 : { ok: true, spentUsd: 5, shares: 8 }));
    expect(await api.cash("0x", WALLET)).toBe(12);
    await api.buy("0x", WALLET, "111", 5, 0.63);
    expect(ops).toEqual([{ op: "cash" }, { op: "buy", assetId: "111", amountUsd: 5, maxPrice: 0.63 }]);
  });
});

describe("hosted runs on Polymarket", () => {
  const deps = (store: ReturnType<typeof agentStore>, pm: RunnerDeps["pm"]) =>
    ({ store, now: () => NOW, credits: { available: async () => 1_000_000n, charge: async () => true }, balanceOf: async () => 0n, candidates: async () => Promise.reject(new Error("no Robinhood Chain candidates expected")), ai: null, idlex: null, sleep: async () => undefined, pm }) as unknown as RunnerDeps;
  it("bet from the creator's Polymarket wallet, recording the bet and the trade", async () => {
    const store = agentStore(new MemoryRedis());
    const a = agent();
    await store.save(a);
    const f = fakeApi();
    const lines = await runAgent(deps(store, { link: async () => ({ wallet: WALLET, session: SIGNER, at: 1 }), api: async () => f.api }), a);
    expect(lines.join("\n")).toMatch(/Bet \$5 on "Yes"/);
    expect((await store.moves(a.id, 5)).some((m) => m.trade && m.link?.includes("polymarket.com"))).toBe(true);
    expect((await store.get(a.id))?.tradesToday).toBe(1);
  });
  it("hold, saying why, when the wallet isn't connected", async () => {
    const store = agentStore(new MemoryRedis());
    const a = agent();
    await store.save(a);
    expect((await runAgent(deps(store, { link: async () => null, api: async () => fakeApi().api }), a)).join("\n")).toMatch(/Polymarket wallet is not connected/);
  });
});
