import { describe, expect, it } from "vitest";
import { encodeAbiParameters, encodeEventTopics, getAddress, parseAbi, verifyMessage, verifyTypedData, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { entrantMessage, handInFingerprint, hostedEnterMessage, linkMessage, walletProofMessage, walletProofTypedJson, type Bounty, type HandInFields } from "../../apps/web/lib/bounties/shared";
import type { AgentRecord, RunRecord } from "../../apps/web/lib/agents/shared";
import { bounties, bountyStore, type BountyDeps } from "../../apps/web/lib/server/bounties";
import { USDG } from "../../apps/web/lib/accounts/chain";
import type { RepoResult } from "../../apps/web/lib/server/repo-check";
import { MemoryRedis } from "../../apps/web/lib/redis";

const DAY = 86_400_000;
const OPENS = Date.parse("2026-11-30T15:00:00Z");
const NOW = OPENS + DAY;
const person = privateKeyToAccount(`0x${"11".repeat(32)}`);
const rival = privateKeyToAccount(`0x${"22".repeat(32)}`);
const agentKey = privateKeyToAccount(`0x${"33".repeat(32)}`);
const rivalAgent = privateKeyToAccount(`0x${"34".repeat(32)}`);
const relayer = "0x9999999999999999999999999999999999999999" as Address;
const SERVICE = { id: "ed1bd215", name: "Stoa trade brief (example)", wallet: getAddress("0x198c5C93259BEacd55862B8bEA0474a78441f995"), price: "0.01" };
const ACCOUNT = (signer: Address) => getAddress(`0x${signer.slice(2, 10).toLowerCase()}${"0".repeat(32)}`);
const TRANSFER = parseAbi(["event Transfer(address indexed from, address indexed to, uint256 value)"]);
const tx = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hex;
const payLog = (from: Address, to: Address, value: bigint) => ({
  address: USDG as Address,
  topics: encodeEventTopics({ abi: TRANSFER, eventName: "Transfer", args: { from, to } }) as Hex[],
  data: encodeAbiParameters([{ type: "uint256" }], [value])
});

const STOA: Bounty = {
  id: "stoa-gasless",
  title: "Pay a Stoa agent service gaslessly with USDG",
  brief: "Build a small agent that buys a Stoa agent service and pays in USDG with an EIP-3009 signature.",
  result: "A public repo, the payment tx hash, and the service result.",
  prize: { amount: "40", token: "USDG" },
  places: 5,
  opens: new Date(OPENS).toISOString(),
  closes: new Date(OPENS + 10 * DAY).toISOString(),
  handIn: { repo: true, payment: "stoa-gasless", result: true }
};
const REPO = "https://github.com/someone/stoa-gasless";
const GOOD_REPO: RepoResult = { checks: [{ name: "Public GitHub repo", ok: true }, { name: "README", ok: true }, { name: "No secrets committed", ok: true }] };

function setup(o: { receipts?: Record<string, Awaited<ReturnType<NonNullable<BountyDeps["receiptOf"]>>>>; repo?: (url: string) => Promise<RepoResult>; list?: Bounty[]; balance?: bigint } = {}) {
  let now = NOW;
  const receipts = o.receipts ?? {};
  const d: BountyDeps = {
    store: bountyStore(new MemoryRedis()),
    list: o.list ?? [STOA],
    reviewers: [],
    now: () => now,
    treasuryBalance: async () => o.balance ?? 1_000_000_000n,
    verify: (address, message, signature) => verifyMessage({ address, message, signature }),
    verifyTyped: (address, typed, signature) => verifyTypedData({ address, ...typed, signature }),
    mainAccountOf: async (s) => ACCOUNT(s),
    agent: async () => null,
    txBy: async () => true,
    paid: async () => false,
    bullPlan: async () => Promise.reject(new Error("no Bull")),
    escrowCreated: async () => null,
    venin: async (_p, t) => (/ignore previous/i.test(t) ? 1 : 0),
    secrets: (t) => (/PRIVATE_KEY=0x[0-9a-f]{64}/i.test(t) ? 1 : 0),
    repoCheck: o.repo ?? (async () => GOOD_REPO),
    receiptOf: async (h) => receipts[h] ?? null,
    stoaServices: async () => [SERVICE]
  };
  const s = bounties(d);
  const step = async (label: string, body: Record<string, unknown>, who = person) =>
    s.entrant({ signer: who.address, ...body, at: now, signature: await who.signMessage({ message: entrantMessage(label, now) }) });
  const link = async (who = person, wallet = agentKey, proof?: Hex) =>
    s.link({
      signer: who.address,
      wallet: wallet.address,
      name: "Payer",
      at: now,
      signature: await who.signMessage({ message: linkMessage(wallet.address, "Payer", now) }),
      walletSignature: proof ?? (await wallet.signMessage({ message: walletProofMessage(wallet.address, ACCOUNT(who.address)) }))
    });
  const enter = (who = person, wallet = agentKey) => step(`enter ${STOA.id} ${wallet.address.toLowerCase()}`, { action: "enter", bounty: STOA.id, wallet: wallet.address }, who);
  const handIn = (fields: HandInFields, who = person, wallet = agentKey) =>
    step(`handin ${STOA.id} ${wallet.address.toLowerCase()} ${handInFingerprint(fields)}`, { action: "handin", bounty: STOA.id, wallet: wallet.address, fields }, who) as Promise<{ ok: boolean; checks: { name: string; ok: boolean; detail?: string }[]; triesLeft?: number }>;
  const mine = (who = person) => step("mine", { action: "mine" }, who) as Promise<{ links: { wallet: string; proven: boolean }[]; entries: { bounty: string; triesLeft: number; submitted?: unknown; checks?: unknown }[] }>;
  return { s, d, step, link, enter, handIn, mine, receipts, setNow: (t: number) => (now = t) };
}

const gasless = (from: Address, time = NOW - 1000) => ({ status: "success", from: relayer, logs: [payLog(from, SERVICE.wallet, 10_000n)], time });

describe("bounty hand-in from the account page: the wallet proves itself once", () => {
  it("links with the wallet's own signature, and refuses one from another wallet", async () => {
    const t = setup();
    const wrong = await rival.signMessage({ message: walletProofMessage(agentKey.address, ACCOUNT(person.address)) });
    await expect(t.link(person, agentKey, wrong)).rejects.toThrow(/not from this wallet/);
    expect(await t.link()).toMatchObject({ ok: true, proven: true });
    expect((await t.mine()).links).toEqual([{ wallet: agentKey.address, name: "Payer", proven: true }]);
  });

  it("links with typed data (EIP-712) too, for wallets that sign only that", async () => {
    const t = setup();
    // Signed from the exact JSON shown on the page, as a wallet's eth_signTypedData_v4 would take it.
    const typed = JSON.parse(walletProofTypedJson(agentKey.address, ACCOUNT(person.address)));
    delete typed.types.EIP712Domain;
    const wrong = await rival.signTypedData(typed);
    await expect(t.link(person, agentKey, wrong)).rejects.toThrow(/not from this wallet/);
    const other = JSON.parse(walletProofTypedJson(agentKey.address, ACCOUNT(rival.address)));
    delete other.types.EIP712Domain;
    await expect(t.link(person, agentKey, await agentKey.signTypedData(other))).rejects.toThrow(/not from this wallet/);
    expect(await t.link(person, agentKey, await agentKey.signTypedData(typed))).toMatchObject({ ok: true, proven: true });
    await t.enter();
  });

  it("a wallet linked without its signature cannot enter from the account page", async () => {
    const t = setup();
    await t.s.link({ signer: person.address, wallet: agentKey.address, name: "Payer", at: NOW, signature: await person.signMessage({ message: linkMessage(agentKey.address, "Payer", NOW) }) });
    await expect(t.enter()).rejects.toThrow(/Prove this wallet/);
    await expect(t.enter(rival)).rejects.toThrow(/Link this wallet to your account first/);
  });
});

describe("bounty hand-in from the account page: the checks", () => {
  const good = (h = tx(1)): HandInFields => ({ repo: REPO, tx: h, result: "https://www.loom.com/share/abc" });

  it("takes a gasless Stoa payment, a public repo with a README and no secrets, and a result link", async () => {
    const t = setup({ receipts: { [tx(1)]: gasless(agentKey.address) } });
    await t.link();
    await t.enter();
    const r = await t.handIn(good());
    expect(r.ok).toBe(true);
    expect(r.checks.map((c) => [c.name, c.ok])).toEqual([
      ["Paid a Stoa agent service", true],
      ["Gasless", true],
      ["Paid after the bounty opened", true],
      ["Public GitHub repo", true],
      ["README", true],
      ["No secrets committed", true],
      ["Result link", true]
    ]);
    const e = (await t.d.store.entry(STOA.id, ACCOUNT(person.address)))!;
    expect(e.submission).toMatchObject({ proof: "onchain", txs: [tx(1)], fields: good() });
    expect((await t.s.publicList())[0]).toMatchObject({ entries: 1, handedIn: 1 });
    // The same signed hand-in sent again is refused; handing in again later replaces it: still one entry, one hand-in.
    await expect(t.handIn(good())).rejects.toThrow(/newer hand-in is already in/);
    t.setNow(NOW + 60_000);
    expect(await t.handIn(good())).toMatchObject({ ok: true });
    expect((await t.s.publicList())[0]).toMatchObject({ entries: 1, handedIn: 1 });
  });

  it("can hand in again until the close: a new hand-in that passes replaces the old, one that fails leaves it", async () => {
    const t = setup({ receipts: { [tx(1)]: gasless(agentKey.address, NOW - 1000), [tx(2)]: gasless(agentKey.address, NOW - 500) } });
    await t.link();
    await t.enter();
    expect(await t.handIn(good(tx(1)))).toMatchObject({ ok: true });
    // A failing one: the payment came from another wallet.
    t.receipts[tx(3)] = gasless(rivalAgent.address, NOW - 400);
    t.setNow(NOW + 60_000);
    expect(await t.handIn({ ...good(tx(3)) })).toMatchObject({ ok: false });
    let e = (await t.d.store.entry(STOA.id, ACCOUNT(person.address)))!;
    expect(e.submission!.fields!.tx).toBe(tx(1));
    t.setNow(NOW + 120_000);
    expect(await t.handIn({ ...good(tx(2)), note: "Second try, with a cleaner write-up." })).toMatchObject({ ok: true });
    e = (await t.d.store.entry(STOA.id, ACCOUNT(person.address)))!;
    expect(e.submission!.fields).toMatchObject({ tx: tx(2), note: "Second try, with a cleaner write-up." });
    t.setNow(Date.parse(STOA.closes) + 1000);
    await expect(t.handIn(good(tx(2)))).rejects.toThrow(/not open/);
  });

  it("missing fields are refused without using a try", async () => {
    const t = setup();
    await t.link();
    await t.enter();
    await expect(t.handIn({ tx: tx(1), result: "https://x.test/r" })).rejects.toThrow(/link to your repo/);
    await expect(t.handIn({ repo: REPO, result: "https://x.test/r" })).rejects.toThrow(/payment transaction/);
    await expect(t.handIn({ repo: REPO, tx: tx(1) })).rejects.toThrow(/link to the result/);
    await expect(t.handIn({ repo: REPO, tx: tx(1), result: "http://x.test/r" })).rejects.toThrow(/https/);
    expect((await t.mine()).entries[0].triesLeft).toBe(3);
  });

  it("a payment the wallet sent itself, or made before the bounty opened, does not pass and uses a try", async () => {
    const t = setup({ receipts: { [tx(2)]: { ...gasless(agentKey.address), from: agentKey.address }, [tx(3)]: gasless(agentKey.address, OPENS - 1000), [tx(4)]: gasless(rival.address) } });
    await t.link();
    await t.enter();
    const self = await t.handIn(good(tx(2)));
    expect(self).toMatchObject({ ok: false, triesLeft: 2 });
    expect(self.checks.find((c) => c.name === "Gasless")).toMatchObject({ ok: false });
    expect((await t.handIn(good(tx(3)))).checks.find((c) => c.name === "Paid after the bounty opened")).toMatchObject({ ok: false });
    // USDG from a different wallet is not this agent's payment.
    const other = await t.handIn(good(tx(4)));
    expect(other.checks[0]).toMatchObject({ name: "Paid a Stoa agent service", ok: false, detail: /No USDG left your linked wallet/ });
    // With nothing paid from the wallet, there is no gasless or timing result to show.
    expect(other.checks.map((c) => c.name)).not.toContain("Gasless");
    await expect(t.handIn(good(tx(1)))).rejects.toThrow(/out of tries/);
  });

  it("an unknown transaction, a repo with secrets, and a payment another entry already used do not pass", async () => {
    const t = setup({
      receipts: { [tx(5)]: gasless(agentKey.address), [tx(6)]: gasless(rivalAgent.address) },
      repo: async (url) => (url.endsWith("leaky") ? { checks: [{ name: "Public GitHub repo", ok: true }, { name: "README", ok: true }, { name: "No secrets committed", ok: false, detail: "Found Wallet private key in .env, line 1." }] } : GOOD_REPO)
    });
    await t.link();
    await t.enter();
    expect((await t.handIn(good(tx(9)))).checks[0]).toMatchObject({ ok: false, detail: /not found on Robinhood Chain/ });
    expect((await t.handIn({ ...good(tx(5)), repo: "https://github.com/someone/leaky" })).checks.find((c) => c.name === "No secrets committed")).toMatchObject({ ok: false, detail: /\.env/ });
    expect((await t.handIn(good(tx(5)))).ok).toBe(true);
    // Another entrant cannot hand in the same payment.
    await t.link(rival, rivalAgent);
    await t.enter(rival, rivalAgent);
    expect((await t.handIn(good(tx(5)), rival, rivalAgent)).checks[0]).toMatchObject({ name: "Payment", ok: false, detail: /another entry/ });
    expect((await t.handIn(good(tx(6)), rival, rivalAgent)).ok).toBe(true);
  });

  it("when GitHub cannot be reached, it says so and does not use a try", async () => {
    const t = setup({ receipts: { [tx(7)]: gasless(agentKey.address) }, repo: async () => ({ unavailable: "GitHub is limiting checks right now" }) });
    await t.link();
    await t.enter();
    await expect(t.handIn(good(tx(7)))).rejects.toThrow(/GitHub is limiting checks right now.*did not use a try/);
    expect((await t.mine()).entries[0].triesLeft).toBe(3);
  });

  it("a hash beside the word key in the note is not taken for a key, but a real key is", async () => {
    const t = setup({ receipts: { [tx(8)]: gasless(agentKey.address) } });
    await t.link();
    await t.enter();
    const leaked = await t.handIn({ ...good(tx(8)), note: `PRIVATE_KEY=0x${"ab".repeat(32)}` });
    expect(leaked.checks.find((c) => c.name === "No secrets in the hand-in")).toMatchObject({ ok: false });
    expect((await t.handIn({ ...good(tx(8)), note: "The payment key step worked." })).ok).toBe(true);
  });
});

describe("bounty hand-in from a Nomad agent's run", () => {
  const NOMAD_PAYER = getAddress("0x6B964478D86454D15C16B67C0e1b7FC5CcF0e147");
  const WALLET = getAddress("0x3d15ea4e11cae7cb5dfe30274140c0a5db10054a");
  const hosted = (over: Partial<AgentRecord> = {}): AgentRecord => ({
    id: "9",
    name: "Scout",
    template: "researcher",
    limits: { perTradeUsd: "0.30", tradesPerDay: 3 },
    runEveryHours: 6,
    status: "active",
    owner: ACCOUNT(person.address),
    signer: person.address,
    account: WALLET,
    salt: "1",
    deferredAction: "0x00",
    sessionAddress: relayer,
    sessionEntityId: 1,
    sessionDeadline: 2_000_000_000,
    packageHash: "0x00",
    mintTx: "0x00",
    createdAt: 0,
    hires: { perDay: 2, maxUsd: "0.25" },
    ...over
  });
  const TEXT = "Bought the Stoa trade brief for HOOKR and summed it up: steady volume, no red flags in the safety check.";
  const run = (txs: Hex[], bought = true): RunRecord => ({
    id: "9-1",
    agentId: "9",
    startedAt: NOW,
    endedAt: NOW + 1000,
    calls: bought ? [{ service: "Stoa", tool: "stoa_buy_service", at: NOW + 500, ok: true }] : [],
    lines: [],
    txs
  });
  async function entered(a: AgentRecord, receipts: Record<string, Awaited<ReturnType<NonNullable<BountyDeps["receiptOf"]>>>>) {
    const t = setup({ receipts });
    t.d.agent = async () => a;
    t.d.nomadPayer = NOMAD_PAYER;
    const at = NOW;
    const enter = async () => t.s.enterHosted({ bounty: STOA.id, agentId: a.id, at, signature: await person.signMessage({ message: hostedEnterMessage(STOA.id, a.id, at) }) });
    return { t, enter };
  }

  it("needs Paid help on to enter, because the hand-in is checked for a paid Stoa call", async () => {
    const { enter } = await entered(hosted({ hires: undefined }), {});
    await expect(enter()).rejects.toThrow(/Turn on Paid help/);
  });

  it("takes a payment from the agent's own wallet, sent by Nomad, with no repo or link", async () => {
    const { t, enter } = await entered(hosted(), { [tx(7)]: { status: "success", from: NOMAD_PAYER, logs: [payLog(WALLET, SERVICE.wallet, 10_000n)], time: NOW + 500 } });
    await enter();
    expect((await t.s.tasks(hosted()))[0].needs?.[0]).toMatch(/stoa_buy_service/);
    expect(await t.s.submitHosted(hosted(), STOA.id, TEXT, run([tx(7)]))).toEqual({ ok: true });
    const e = (await t.d.store.entry(STOA.id, ACCOUNT(person.address)))!;
    expect(e.submission?.fields?.tx).toBe(tx(7));
    expect(e.submission?.checks?.map((c) => [c.name, c.ok])).toEqual([["Paid a Stoa agent service", true], ["Gasless", true], ["Paid after the bounty opened", true]]);
  });

  it("takes a payment Nomad's wallet made for the agent's run, and says so", async () => {
    const { t, enter } = await entered(hosted(), { [tx(8)]: { status: "success", from: NOMAD_PAYER, logs: [payLog(NOMAD_PAYER, SERVICE.wallet, 10_000n)], time: NOW + 500 } });
    await enter();
    expect(await t.s.submitHosted(hosted(), STOA.id, TEXT, run([tx(8)]))).toEqual({ ok: true });
    const checks = (await t.d.store.entry(STOA.id, ACCOUNT(person.address)))!.submission!.checks!;
    expect(checks[0].detail).toMatch(/paid by Nomad for this agent's run/);
    expect(checks[1]).toMatchObject({ name: "Gasless", ok: true });
  });

  it("does not take a run with no Stoa call, a payment below the price, or one another entry used", async () => {
    const { t, enter } = await entered(hosted(), {
      [tx(9)]: { status: "success", from: NOMAD_PAYER, logs: [payLog(WALLET, SERVICE.wallet, 5_000n)], time: NOW + 500 }
    });
    await enter();
    expect(await t.s.submitHosted(hosted(), STOA.id, TEXT, run([], false))).toMatchObject({ ok: false, problem: /did not pay for a Stoa agent service/ });
    expect(await t.s.submitHosted(hosted(), STOA.id, TEXT, run([tx(9)]))).toMatchObject({ ok: false, problem: /Paid a Stoa agent service/ });
    expect((await t.d.store.entry(STOA.id, ACCOUNT(person.address)))!.tries).toBe(2);
  });

  it("does not use a try when the chain does not answer", async () => {
    const { t, enter } = await entered(hosted(), {});
    t.d.receiptOf = async () => Promise.reject(new Error("rpc down"));
    await enter();
    expect(await t.s.submitHosted(hosted(), STOA.id, TEXT, run([tx(7)]))).toMatchObject({ ok: false, problem: /could not read the chain/ });
    expect((await t.d.store.entry(STOA.id, ACCOUNT(person.address)))!.tries).toBe(0);
  });
});

describe("dry-run bounties", () => {
  it("open without a prize, only for their testers, and never show on the site", async () => {
    const t = setup({ list: [{ ...STOA, testers: [ACCOUNT(person.address)] }], balance: 0n, receipts: { [tx(1)]: gasless(agentKey.address) } });
    expect(await t.s.publicList()).toEqual([]);
    await expect(t.s.publicOne(STOA.id)).rejects.toThrow(/no bounty by that name/);
    await t.link(rival, rivalAgent);
    await expect(t.enter(rival, rivalAgent)).rejects.toThrow(/no bounty by that name/);
    await t.link();
    expect(await t.enter()).toMatchObject({ ok: true });
    expect((await t.handIn({ repo: REPO, tx: tx(1), result: "https://x.test/r" })).ok).toBe(true);
    expect((await t.s.lockList()).bounties).toEqual([]);
  });
});
