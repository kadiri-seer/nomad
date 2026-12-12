import { describe, expect, it } from "vitest";
import { encodeAbiParameters, encodeEventTopics, type Address, type Hex } from "viem";
import { IDENTITY_ABI, IDENTITY_REGISTRY, passportUrl, REGISTRY_FUNCTIONS } from "../../apps/web/lib/erc8004/shared";
import { registerPassport } from "../../apps/web/lib/server/agent-api";
import { passports, type RunnerDeps } from "../../apps/web/lib/server/runner";
import { agentStore } from "../../apps/web/lib/server/agents-store";
import { MemoryRedis } from "../../apps/web/lib/redis";
import type { AgentRecord } from "../../apps/web/lib/agents/shared";

const WALLET = "0x00000000000000000000000000000000000a11ce" as Address;
const OTHER = "0x0000000000000000000000000000000000000b0b" as Address;
const TX = `0x${"ab".repeat(32)}` as Hex;
/** A grant that names the registry (as every grant made from now on does). */
const GRANT = `0x00${IDENTITY_REGISTRY.slice(2)}` as Hex;

const agent = () =>
  ({ id: "7", name: "Scout", template: "blank", status: "active", owner: OTHER, account: WALLET, deferredAction: GRANT, createdAt: 1, limits: {}, runEveryHours: 6 }) as unknown as AgentRecord;
const registered = (id: bigint, owner: Address) => ({
  address: IDENTITY_REGISTRY,
  topics: encodeEventTopics({ abi: IDENTITY_ABI, eventName: "Registered", args: { agentId: id, owner } }) as Hex[],
  data: encodeAbiParameters([{ type: "string" }], [passportUrl("7")])
});

describe("ERC-8004 identities for hosted agents", () => {
  it("registers from the agent's own wallet, pointing at Nomad's file, and reads its id back", async () => {
    let sent: { to: Address; data: Hex }[] = [];
    const r = await registerPassport(agent(), async (calls) => ((sent = calls), TX), async () => ({ status: "success", logs: [registered(31337n, OTHER), registered(31338n, WALLET)] }));
    expect(r).toEqual({ id: "31338", tx: TX });
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toBe(IDENTITY_REGISTRY);
    expect(sent[0].data.slice(0, 10)).toBe(REGISTRY_FUNCTIONS[0]);
    await expect(registerPassport(agent(), async () => TX, async () => ({ status: "success", logs: [registered(1n, OTHER)] }))).rejects.toThrow(/did not record an id for its wallet/);
    await expect(registerPassport(agent(), async () => TX, async () => ({ status: "reverted", logs: [] }))).rejects.toThrow(/did not go through/);
  });

  it("the schedule registers waiting agents once, skips ones whose key cannot, and stops after 3 failed tries", async () => {
    const store = agentStore(new MemoryRedis());
    let fails = false;
    const d = { store, now: () => 5, passport: async () => (fails ? Promise.reject(new Error("no credits")) : { id: "42", tx: TX }) } as unknown as RunnerDeps;
    await store.save(agent());
    await store.queuePassport("7", true);
    expect(await passports(d)).toEqual([{ id: "7", text: expect.stringMatching(/agent #42 in the ERC-8004 registry on Robinhood Chain/) }]);
    expect((await store.get("7"))!.passport).toEqual({ id: "42", tx: TX, at: 5 });
    expect(await store.passportQueue()).toEqual([]);
    // An older grant without the registry: nothing is sent, and it leaves the queue.
    const old = { ...agent(), id: "8", deferredAction: "0x00" as Hex };
    await store.save(old);
    await store.queuePassport("8", true);
    expect(await passports(d)).toEqual([]);
    expect(await store.passportQueue()).toEqual([]);
    // Failing: tried again on the next wakes, then stopped with a message to its creator.
    fails = true;
    await store.save({ ...agent(), id: "9" });
    await store.queuePassport("9", true);
    for (let i = 0; i < 3; i++) await passports(d);
    expect((await store.get("9"))!.passportTries).toBe(3);
    expect(await store.passportQueue()).toEqual([]);
    expect((await store.moves("9", 1))[0]).toMatchObject({ report: true, text: expect.stringMatching(/could not be set up \(no credits\)/) });
  });
});
