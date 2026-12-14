import { describe, expect, it } from "vitest";
import { createClient, custom, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { encodeDeferredActionWithSignature, PermissionBuilder, PermissionType, toModularAccountV2 } from "@alchemy/smart-accounts";
import { robinhood } from "../../apps/web/lib/accounts/client";
import { STOA_ROUTER } from "../../apps/web/lib/accounts/chain";
import { grantSigns, grantUsesLongbow, grantUsesRegistry, grantUsesTokyo, LONGBOW_FUNCTIONS, SESSION_FUNCTIONS, sessionPermissions } from "../../apps/web/lib/agents/wallet";
import { agentPayWallet, applyPayGrant, publicAgent, setUpPaying, signingAllowed } from "../../apps/web/lib/server/agent-api";
import { mergeAfterRun } from "../../apps/web/lib/server/runner";
import { agentStore } from "../../apps/web/lib/server/agents-store";
import { MemoryRedis } from "../../apps/web/lib/redis";
import type { AgentRecord } from "../../apps/web/lib/agents/shared";

const SESSION = privateKeyToAccount(`0x${"22".repeat(32)}`).address;
const WALLET = "0x3d15ea4e11cae7cb5dfe30274140c0a5db10054a" as Address;
const NOW = 1_800_000_000_000;
const DEADLINE = NOW / 1000 + 300 * 86_400;

/** A grant built the way the account page builds one (no chain needed for this part), with signing on or off. */
async function grant(signs: boolean, entityId = 2, longbow = false) {
  const transport = custom({ async request({ method }) { if (method === "eth_chainId") return "0x1237"; if (method === "eth_getCode") return "0x"; throw new Error(`no ${method} here`); } });
  const owner = privateKeyToAccount(`0x${"11".repeat(32)}`);
  const account = await toModularAccountV2({ client: createClient({ chain: robinhood, transport }), owner, accountAddress: WALLET });
  const client = createClient({ account, chain: robinhood, transport }) as never;
  const b = new PermissionBuilder({ client, key: { publicKey: SESSION, type: "secp256k1" }, entityId, nonce: 1n, deadline: Math.floor(Date.now() / 1000) + 86_400 * 300 }).addPermissions({
    permissions: longbow
      ? sessionPermissions()
      : [
          { type: PermissionType.FUNCTIONS_ON_ALL_CONTRACTS, data: { functions: [SESSION_FUNCTIONS.approve] } },
          { type: PermissionType.FUNCTIONS_ON_CONTRACT, data: { address: STOA_ROUTER, functions: [SESSION_FUNCTIONS.stoaSwap] } }
        ]
  });
  (b as unknown as { validationConfig: { isSignatureValidation: boolean } }).validationConfig.isSignatureValidation = signs;
  const { typedData, fullPreSignatureDeferredActionPayload } = await b.compileDeferred();
  const sig = await account.signTypedData(typedData as never);
  return encodeDeferredActionWithSignature({ fullPreSignatureDeferredActionPayload, sig }) as Hex;
}

const agent = (over: Partial<AgentRecord> = {}): AgentRecord => ({
  id: "4",
  name: "Scout",
  template: "researcher",
  limits: { perTradeUsd: "0.30", tradesPerDay: 3 },
  runEveryHours: 6,
  status: "active",
  owner: WALLET,
  signer: WALLET,
  account: WALLET,
  salt: "1",
  deferredAction: "0xdead",
  sessionAddress: SESSION,
  sessionEntityId: 1,
  sessionDeadline: 2_000_000_000,
  packageHash: "0x00",
  mintTx: "0x00",
  createdAt: 0,
  ...over
});

describe("agent wallets: a grant that signs", () => {
  it("reads from the grant itself whether its key may sign for the wallet", async () => {
    const yes = await grant(true);
    const no = await grant(false);
    expect(grantSigns(yes, 2)).toBe(true);
    expect(grantSigns(no, 2)).toBe(false);
    expect(grantSigns(yes, 3)).toBe(false);
  });

  it("an existing agent takes its creator's new grant and keeps the old one to go back to", async () => {
    const g = await grant(true);
    const next = applyPayGrant(agent(), { deferredAction: g, sessionEntityId: 2, sessionDeadline: DEADLINE }, NOW);
    expect(next).toMatchObject({ deferredAction: g, sessionEntityId: 2, sessionDeadline: DEADLINE, sessionSigns: true, prevSession: { deferredAction: "0xdead", entityId: 1, deadline: 2_000_000_000 } });
  });

  it("refuses a grant that does not sign, is for another key, or has the wrong deadline", async () => {
    expect(() => applyPayGrant(agent(), { deferredAction: "0x" + "ab".repeat(200), sessionEntityId: 2, sessionDeadline: DEADLINE }, NOW)).toThrow(/does not let the key sign/);
    const g = await grant(true);
    expect(() => applyPayGrant(agent({ sessionAddress: "0x1111111111111111111111111111111111111111" }), { deferredAction: g, sessionEntityId: 2, sessionDeadline: DEADLINE }, NOW)).toThrow(/runner key/);
    expect(() => applyPayGrant(agent(), { deferredAction: g, sessionEntityId: 2, sessionDeadline: NOW / 1000 - 1 }, NOW)).toThrow(/deadline/);
    expect(() => applyPayGrant(agent({ sessionSigns: true }), { deferredAction: g, sessionEntityId: 2, sessionDeadline: DEADLINE }, NOW)).toThrow(/already pays/);
  });
});

describe("agent wallets: putting the signing grant on chain", () => {
  const regranted = () => ({ ...agent(), deferredAction: "0xbeef" as Hex, sessionEntityId: 2, sessionSigns: true, prevSession: { deferredAction: "0xdead" as Hex, entityId: 1, deadline: 2_000_000_000 } });
  async function world(a: AgentRecord) {
    const store = agentStore(new MemoryRedis());
    await store.save(a);
    const env = { store, secret: `0x${"77".repeat(32)}` as Hex, sponsor: {} as never, bundlerUrl: "" };
    return { store, env };
  }

  it("does nothing when the wallet already signs, and forgets the old grant", async () => {
    const a = regranted();
    const { store, env } = await world(a);
    const sent: unknown[] = [];
    expect(await setUpPaying(env, a, { canSign: async () => true, send: async (_a, c) => sent.push(c) })).toBe(true);
    expect(sent).toEqual([]);
    expect((await store.get("4"))!.prevSession).toBeUndefined();
  });

  it("sends one harmless operation, then checks signing again; once a day at most", async () => {
    const a = regranted();
    const { env } = await world(a);
    let signs = false;
    const sent: { to: Address; data: Hex }[][] = [];
    const io = { canSign: async () => signs, send: async (_a: AgentRecord, c: { to: Address; data: Hex }[]) => ((signs = true), sent.push(c)), today: "2026-11-29" };
    expect(await setUpPaying(env, a, io)).toBe(true);
    expect(sent[0][0].data.slice(0, 10)).toBe("0x095ea7b3");
    expect(sent[0][0].data.endsWith("0".repeat(64))).toBe(true);
    signs = false;
    expect(await setUpPaying(env, a, io)).toBe(false);
    expect(sent).toHaveLength(1);
  });

  it("goes back to the old grant when the operation went through but signing still fails", async () => {
    const a = regranted();
    const { store, env } = await world(a);
    expect(await setUpPaying(env, a, { canSign: async () => false, send: async () => "ok" })).toBe(false);
    const saved = (await store.get("4"))!;
    expect([saved.deferredAction, saved.sessionEntityId, saved.sessionSigns, saved.prevSession]).toEqual(["0xdead", 1, undefined, undefined]);
    expect([a.deferredAction, a.sessionSigns]).toEqual(["0xdead", undefined]);
    expect((await store.moves("4", 5))[0].text).toMatch(/keeps its earlier key/);
  });

  it("when the operation itself fails, waits a day before going back", async () => {
    const a = regranted();
    const { store, env } = await world(a);
    const io = (today: string) => ({ canSign: async () => false, send: async () => Promise.reject(new Error("bundler down")), today });
    expect(await setUpPaying(env, a, io("2026-11-29"))).toBe(false);
    expect((await store.get("4"))!.prevSession?.fails).toBe(1);
    expect(a.sessionSigns).toBe(true);
    expect(await setUpPaying(env, a, io("2026-11-30"))).toBe(false);
    expect((await store.get("4"))!.sessionEntityId).toBe(1);
  });

  it("undoes nothing when the chain cannot be asked", async () => {
    const a = regranted();
    const { store, env } = await world(a);
    let n = 0;
    const io = { canSign: async () => (n++ === 0 ? false : Promise.reject(new Error("rpc down"))), send: async () => "ok" };
    expect(await setUpPaying(env, a, io)).toBe(false);
    expect((await store.get("4"))!.sessionEntityId).toBe(2);
    expect((await store.get("4"))!.sessionSigns).toBe(true);
  });

  it("keeps a pause its creator made while the run was setting up", async () => {
    const a = regranted();
    const { store, env } = await world(a);
    await store.save({ ...a, status: "paused" });
    await setUpPaying(env, a, { canSign: async () => true });
    expect((await store.get("4"))!.status).toBe("paused");
  });
});

describe("a run's save keeps what the creator changed meanwhile", () => {
  it("takes pause, paid help and a new grant from the stored record, and keeps the run's own state", () => {
    const start = agent();
    const grantAtStart = JSON.stringify(["0xdead", 1, 2_000_000_000, null, null]);
    const ran = { ...start, lastRunAt: 99, tradesToday: 2 };
    const stored = { ...start, status: "paused" as const, hires: { perDay: 1, maxUsd: "0.25" }, deferredAction: "0xbeef" as Hex, sessionEntityId: 2, sessionSigns: true };
    const out = mergeAfterRun(ran, stored, grantAtStart);
    expect(out).toMatchObject({ status: "paused", hires: { perDay: 1, maxUsd: "0.25" }, deferredAction: "0xbeef", sessionEntityId: 2, sessionSigns: true, lastRunAt: 99, tradesToday: 2 });
    const off = mergeAfterRun({ ...start, hires: { perDay: 1, maxUsd: "0.25" } }, start, grantAtStart);
    expect("hires" in off).toBe(false);
  });
});

describe("agent wallets: signing stops at the grant's deadline", () => {
  it("Nomad does not sign for a wallet past its deadline, or without a signing grant", async () => {
    const a = agent({ sessionSigns: true, sessionDeadline: 1_900_000_000 });
    expect(signingAllowed(a, 1_899_999_999_000)).toBe(true);
    expect(signingAllowed(a, 1_900_000_000_000)).toBe(false);
    expect(signingAllowed(agent(), NOW)).toBe(false);
    expect(await agentPayWallet(a, `0x${"77".repeat(32)}`, 1_900_000_001_000)).toBeNull();
  });
});

describe("agent wallets: a grant that includes Longbow", () => {
  it("lets the key call only the vault's and Morpho's money functions there, and fits the size the server takes", async () => {
    expect(LONGBOW_FUNCTIONS.vault).toEqual(["0x6e553f65", "0xb460af94", "0xba087652"]);
    expect(LONGBOW_FUNCTIONS.morpho).toHaveLength(4);
    const g = await grant(true, 2, true);
    expect(grantUsesLongbow(g)).toBe(true);
    expect(grantUsesRegistry(g)).toBe(true);
    expect(grantUsesRegistry(await grant(true))).toBe(false);
    expect(grantUsesTokyo(g)).toBe(true);
    expect(grantSigns(g, 2)).toBe(true);
    expect(grantUsesLongbow(await grant(true))).toBe(false);
    expect(g.length).toBeLessThan(12_000);
  });

  it("can be given to an agent that already signs, and a rollback restores what the earlier grant could do", async () => {
    const g = await grant(true, 2, true);
    const plain = await grant(true);
    expect(() => applyPayGrant(agent({ sessionSigns: true }), { deferredAction: plain, sessionEntityId: 2, sessionDeadline: DEADLINE }, NOW)).toThrow(/already pays/);
    const next = applyPayGrant(agent({ sessionSigns: true }), { deferredAction: g, sessionEntityId: 2, sessionDeadline: DEADLINE }, NOW);
    expect(next).toMatchObject({ deferredAction: g, sessionSigns: true, prevSession: { deferredAction: "0xdead", entityId: 1, signs: true } });
    expect(publicAgent(next).sessionLongbow).toBe(true);
    expect(publicAgent(agent()).sessionLongbow).toBe(false);
    expect(() => applyPayGrant(agent({ sessionSigns: true, deferredAction: g }), { deferredAction: g, sessionEntityId: 2, sessionDeadline: DEADLINE }, NOW)).toThrow(/already pays/);
    // The new grant fails on chain twice: back to the earlier key, which signed but had no Longbow.
    const redis = new MemoryRedis();
    const store = agentStore(redis);
    await store.save(next);
    const env = { store, secret: "0x00" as Hex, sponsor: {} as never, bundlerUrl: "" };
    await setUpPaying(env, next, { canSign: async () => false, send: async () => undefined, today: "a" });
    const back = (await store.get("4"))!;
    expect(back).toMatchObject({ deferredAction: "0xdead", sessionEntityId: 1, sessionSigns: true });
    expect(publicAgent(back).sessionLongbow).toBe(false);
    expect(back.prevSession).toBeUndefined();
  });
});
