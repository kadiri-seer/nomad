import { describe, expect, it } from "vitest";
import { decodeFunctionData, getAddress, toFunctionSelector } from "viem";
import { MemoryRedis } from "../../apps/web/lib/redis";
import { checkToken, claimData, connectAction, ESCROW_ABI, FACTORY_ABI, feesToAgentData, KEY_RE, ponsMessage, PONS_PAIR, approveAction, backAction, feesAction } from "../../apps/web/lib/pons/shared";
import { ponsAccounts, PonsError, type LaunchBody, type PonsApi, type PonsLaunch } from "../../apps/web/lib/server/pons";
import { grantUsesPons, sessionPermissions } from "../../apps/web/lib/agents/wallet";
import { stepKind, stepVerb } from "../../apps/web/lib/live/shared";

const SECRET = `0x${"ab".repeat(32)}` as const;
const OWNER = "0x3333333333333333333333333333333333333333" as const;
const AGENT = { id: "ag1", name: "Scout", account: "0x4444444444444444444444444444444444444444" as const };
const TOKEN = "0x5555555555555555555555555555555555555555";
const KEY = "pons_live_abcdefghijklmnop1234";

/** A stand-in for Pons' Launch API that records what it was sent. */
function fakePons(o: { refuse?: boolean; land?: "confirmed" | "failed" } = {}) {
  const sent: { launches: { body: LaunchBody; idem: string }[]; previews: LaunchBody[] } = { launches: [], previews: [] };
  const api = (key: string): PonsApi => ({
    limits: async () => {
      if (key !== KEY) throw new PonsError("Pons: invalid key", 401, "unauthorized");
      return { budget_remaining_usd: 5 };
    },
    preview: async (b) => {
      sent.previews.push(b);
      if (o.refuse) throw new PonsError("Pons: name blocked", 422, "name_blocked");
      return {};
    },
    launch: async (b, idem) => {
      sent.launches.push({ body: b, idem });
      return { id: "ln_1", status: "queued", poll_after_ms: 1 } satisfies PonsLaunch;
    },
    status: async () => (o.land === "failed" ? { id: "ln_1", status: "failed", error: { code: "reverted", message: "it reverted" } } : { id: "ln_1", status: "confirmed", token: TOKEN, pool_id: `0x${"77".repeat(32)}`, tx_hash: `0x${"88".repeat(32)}` })
  });
  return { api, sent };
}

describe("Pons proposals and launches", () => {
  const setup = (o: Parameters<typeof fakePons>[0] = {}, t = { now: 1_000_000 }) => {
    const f = fakePons(o);
    const landed: string[] = [];
    const pons = ponsAccounts({ redis: new MemoryRedis(), secret: SECRET, api: f.api, now: () => t.now, onLanded: async (p) => void landed.push(p.id) });
    return { pons, f, landed, t };
  };

  it("keeps only a key Pons accepts, and never shows it back", async () => {
    const { pons } = setup();
    await expect(pons.link(OWNER, "pons_live_wrongwrongwrong1")).rejects.toThrow(/invalid key/);
    expect((await pons.status(OWNER)).linked).toBe(false);
    const s = await pons.link(OWNER, KEY);
    expect(s).toEqual({ linked: true, hint: "1234", connectedAt: 1_000_000 });
    expect(JSON.stringify(s)).not.toContain(KEY);
    await pons.unlink(OWNER);
    expect((await pons.status(OWNER)).linked).toBe(false);
  });

  it("checks names and symbols as Pons does", () => {
    expect(checkToken("Night Owl", "$owl")).toEqual({ ok: true, name: "Night Owl", symbol: "OWL" });
    expect(checkToken("Night  Owl", "OWL")).toEqual({ ok: true, name: "Night Owl", symbol: "OWL" });
    expect(checkToken("Night-Owl", "OWL").ok).toBe(false);
    expect(checkToken("A".repeat(33), "OWL").ok).toBe(false);
    expect(checkToken("Owl", "TOOLONGSYMB").ok).toBe(false);
    expect(checkToken("Owl", "O-L").ok).toBe(false);
    expect(KEY_RE.test(KEY)).toBe(true);
    expect(KEY_RE.test("sk_live_abcdefghijklmnop")).toBe(false);
  });

  it("launches an approved proposal once, paired with USDG, with the creator's choices and the proposal as its key", async () => {
    const { pons, f, landed } = setup();
    await pons.link(OWNER, KEY);
    const p = await pons.propose(OWNER, AGENT, { name: "Night Owl", symbol: "owl", why: "Tracks late trading.", website: "https://example.com" });
    expect(p.status).toBe("waiting");
    const done = await pons.launch(OWNER, p, async () => "data:image/png;base64,AAAA", { taxBps: 0, buyback: false }, 10_000);
    expect(done.status).toBe("launched");
    expect(done.token).toBe(getAddress(TOKEN));
    expect(f.sent.previews).toHaveLength(1);
    expect(f.sent.launches).toHaveLength(1);
    const body = f.sent.launches[0].body;
    expect(f.sent.launches[0].idem).toBe(p.id);
    expect(body).toMatchObject({ name: "Night Owl", symbol: "OWL", pair_token: PONS_PAIR, creator_tax_bps: 0, buyback_enabled: false, socials: { website: "https://example.com" } });
    expect(Object.keys(body).sort()).toEqual(["buyback_enabled", "creator_tax_bps", "image_base64", "name", "pair_token", "socials", "symbol"]);
    // A second check of the same launch records it once.
    await pons.refresh(OWNER, { ...done, status: "launching" });
    expect(landed).toEqual([p.id]);
    expect((await pons.launched(AGENT.id)).map((l) => l.symbol)).toEqual(["OWL"]);
  });

  it("does not launch what Pons refuses at preview", async () => {
    const { pons, f } = setup({ refuse: true });
    await pons.link(OWNER, KEY);
    const p = await pons.propose(OWNER, AGENT, { name: "Owl", symbol: "OWL", why: "x" });
    await expect(pons.launch(OWNER, p, async () => "x", { taxBps: 0, buyback: false }, 10)).rejects.toMatchObject({ code: "name_blocked" });
    expect(f.sent.launches).toHaveLength(0);
  });

  it("records a failed launch", async () => {
    const { pons, landed } = setup({ land: "failed" });
    await pons.link(OWNER, KEY);
    const p = await pons.propose(OWNER, AGENT, { name: "Owl", symbol: "OWL", why: "x" });
    const done = await pons.launch(OWNER, p, async () => "x", { taxBps: 0, buyback: false }, 10_000);
    expect(done.status).toBe("failed");
    expect(done.error).toBe("it reverted");
    expect(landed).toEqual([]);
  });

  it("sends the creator tax and buyback the creator chose, and binds them to the signature", async () => {
    const { pons, f } = setup();
    await pons.link(OWNER, KEY);
    const p = await pons.propose(OWNER, AGENT, { name: "Hawk", symbol: "HAWK", why: "y" });
    const done = await pons.launch(OWNER, p, async () => "x", { taxBps: 250, buyback: true }, 10_000);
    expect(f.sent.launches[0].body).toMatchObject({ creator_tax_bps: 250, buyback_enabled: true });
    expect(done).toMatchObject({ taxBps: 250, buyback: true });
    expect(approveAction(p.id, 250, true)).not.toBe(approveAction(p.id, 0, false));
  });

  it("keeps a proposal waiting until its creator decides", async () => {
    const { pons, t } = setup();
    await pons.link(OWNER, KEY);
    await pons.propose(OWNER, AGENT, { name: "Owl", symbol: "OWL", why: "x" });
    t.now += 30 * 86_400_000;
    expect((await pons.proposals(OWNER))[0].status).toBe("waiting");
  });

  it("refuses a proposal without a reason", async () => {
    const { pons } = setup();
    await expect(pons.propose(OWNER, AGENT, { name: "Owl", symbol: "OWL", why: "  " })).rejects.toThrow(/why/);
  });
});

describe("Pons calls and permissions", () => {
  it("sends a launch's fees to the agent, and claims only USDG to the caller", () => {
    const d = decodeFunctionData({ abi: FACTORY_ABI, data: feesToAgentData(TOKEN, AGENT.account) });
    expect(d.functionName).toBe("transferCreatorFeeRecipient");
    expect(d.args).toEqual([getAddress(TOKEN), getAddress(AGENT.account)]);
    const c = decodeFunctionData({ abi: ESCROW_ABI, data: claimData() });
    expect(c.functionName).toBe("claimToken");
    expect(c.args).toEqual([PONS_PAIR]);
  });

  it("gives the runner key only claimToken on Pons' escrow", () => {
    const p = sessionPermissions().filter((x) => JSON.stringify(x).toLowerCase().includes("bb7cfc31"));
    expect(p).toHaveLength(1);
    expect((p[0].data as { functions: string[] }).functions).toEqual([toFunctionSelector("claimToken(address)")]);
    expect(grantUsesPons(`0x00${"bb7cfc31ce0f041d8c63c6a21d8c1076e29ee95c"}00`)).toBe(true);
    expect(grantUsesPons("0x00")).toBe(false);
  });

  it("keeps sending fees to the agent and back as different signed actions", () => {
    expect(backAction("pp_abcdefghij")).not.toBe(feesAction("pp_abcdefghij", `0x${"11".repeat(32)}`));
  });

  it("binds a key connection to the key itself", () => {
    expect(connectAction(KEY)).not.toBe(connectAction("pons_live_other_key_123456"));
    expect(ponsMessage(OWNER, connectAction(KEY), 5)).toContain(OWNER.toLowerCase());
  });

  it("shows launches and claims on Live", () => {
    expect(stepKind("Pons", "pons_propose_launch")).toBe("launch");
    expect(stepKind("Pons", "pons_claim_fees")).toBe("earn");
    expect(stepVerb("earn", true)).toBe("fees claimed");
  });
});
