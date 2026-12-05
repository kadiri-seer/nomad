import { describe, expect, it } from "vitest";
import { createHash, randomBytes } from "node:crypto";
import type { Address } from "viem";
import { MemoryRedis } from "../../apps/web/lib/redis";
import { agentStore } from "../../apps/web/lib/server/agents-store";
import { allowMessage, authServerMetadata, createCode, exchange, getClient, registerClient, resourceMetadata, revoke, validRedirect, verifyAccess, type Grant } from "../../apps/web/lib/server/oauth";
import { callTool, handleMcp, pickAgent, TOOLS, type McpDeps } from "../../apps/web/lib/server/nomad-mcp";
import type { AgentRecord } from "../../apps/web/lib/agents/shared";

const SIGNER = "0x5555555555555555555555555555555555555555" as Address;
const OWNER = "0x1111111111111111111111111111111111111111" as Address;
const pkce = () => {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
};
const form = (o: Record<string, string>) => new URLSearchParams(o);

describe("connecting an app (OAuth)", () => {
  it("publishes where to register, sign in and get tokens", () => {
    expect(authServerMetadata()).toMatchObject({ issuer: "https://www.thenomad.website", code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"] });
    expect(resourceMetadata()).toMatchObject({ resource: "https://www.thenomad.website/mcp", authorization_servers: ["https://www.thenomad.website"] });
  });
  it("registers apps with https (or local) return addresses only", async () => {
    const r = new MemoryRedis();
    const c = await registerClient(r, { client_name: "ChatGPT", redirect_uris: ["https://chatgpt.com/connector_platform_oauth_redirect"] });
    expect(await getClient(r, c.id)).toMatchObject({ name: "ChatGPT" });
    await expect(registerClient(r, { redirect_uris: ["http://evil.example/cb"] })).rejects.toThrow();
    await expect(registerClient(r, { redirect_uris: [] })).rejects.toThrow();
    expect(validRedirect("http://localhost:3334/callback")).toBe(true);
    expect(validRedirect("javascript:alert(1)")).toBe(false);
  });
  it("trades a code once, with the right PKCE verifier, for tokens that work and refresh once", async () => {
    const r = new MemoryRedis();
    const client = await registerClient(r, { client_name: "Claude", redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] });
    const { verifier, challenge } = pkce();
    const code = await createCode(r, { client, redirectUri: client.redirectUris[0], challenge, signer: SIGNER, owner: OWNER });
    await expect(exchange(r, form({ grant_type: "authorization_code", code, client_id: client.id, code_verifier: pkce().verifier }))).rejects.toThrow(/PKCE/);
    // A failed try burns the code too.
    await expect(exchange(r, form({ grant_type: "authorization_code", code, client_id: client.id, code_verifier: verifier }))).rejects.toThrow(/unknown, used or expired/);
    const code2 = await createCode(r, { client, redirectUri: client.redirectUris[0], challenge, signer: SIGNER, owner: OWNER });
    const t = await exchange(r, form({ grant_type: "authorization_code", code: code2, client_id: client.id, code_verifier: verifier, redirect_uri: client.redirectUris[0] }));
    expect(t).toMatchObject({ token_type: "Bearer", expires_in: 3600, scope: "agents" });
    expect(await verifyAccess(r, t.access_token)).toMatchObject({ signer: SIGNER, owner: OWNER, clientName: "Claude" });
    const t2 = await exchange(r, form({ grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: client.id }));
    expect(await verifyAccess(r, t2.access_token)).toMatchObject({ signer: SIGNER });
    await expect(exchange(r, form({ grant_type: "refresh_token", refresh_token: t.refresh_token }))).rejects.toThrow(/unknown, used or revoked/);
    await revoke(r, t2.refresh_token);
    await expect(exchange(r, form({ grant_type: "refresh_token", refresh_token: t2.refresh_token }))).rejects.toThrow();
    expect(await verifyAccess(r, "nma_" + "x".repeat(43))).toBeNull();
  });
  it("refuses a code sent to another app", async () => {
    const r = new MemoryRedis();
    const a = await registerClient(r, { redirect_uris: ["https://a.example/cb"] });
    const b = await registerClient(r, { redirect_uris: ["https://b.example/cb"] });
    const { verifier, challenge } = pkce();
    const code = await createCode(r, { client: a, redirectUri: a.redirectUris[0], challenge, signer: SIGNER, owner: OWNER });
    await expect(exchange(r, form({ grant_type: "authorization_code", code, client_id: b.id, code_verifier: verifier }))).rejects.toThrow(/another app/);
  });
  it("asks the person to sign for one app and says it can't move money", () => {
    expect(allowMessage("nmc_1", "ChatGPT", SIGNER, 5)).toBe(`Nomad: allow ChatGPT (nmc_1) to see and manage my agents for ${SIGNER.toLowerCase()} at 5. It cannot move my money.`);
  });
});

const agent = (id: string, name: string, over: Partial<AgentRecord> = {}) =>
  ({ id, name, template: "trader", limits: { perTradeUsd: "1.00", tradesPerDay: 3 }, runEveryHours: 6, status: "active", owner: OWNER, signer: SIGNER, account: "0x3333333333333333333333333333333333333333", salt: "1", deferredAction: "0x", sessionAddress: SIGNER, sessionEntityId: 1, sessionDeadline: 0, packageHash: "0x", mintTx: "0x", createdAt: 0, ...over }) as AgentRecord;
const grant: Grant = { clientId: "nmc_1", clientName: "ChatGPT", signer: SIGNER, owner: OWNER, scope: "agents", at: 0 };

async function setup() {
  const redis = new MemoryRedis();
  const store = agentStore(redis);
  await store.create(agent("1", "Scout", { account: "0x3333333333333333333333333333333333333331" }));
  await store.create(agent("2", "Scholar", { template: "researcher", account: "0x3333333333333333333333333333333333333332" }));
  await store.create(agent("3", "Other person's", { signer: "0x9999999999999999999999999999999999999999", account: "0x3333333333333333333333333333333333333333" }));
  await store.addMove("1", { at: 1_800_000_000_000, text: "Bought HOOKR for 1.00 USDG." });
  const d: McpDeps = {
    store,
    redis,
    portfolio: async (a) => (a.id === "1" ? { id: "1", usdg: 4, holdings: [{ symbol: "HOOKR", token: "0x4444444444444444444444444444444444444444", amount: 2, valueUsd: 1.2, costUsd: 1, changePct: 20, boughtAt: 1 }], valueUsd: 5.2, partial: false, putInUsd: 5, pnlUsd: 0.2, pnlPct: 4, hyperliquid: undefined } : null),
    bounties: async () => [{ id: "b1", title: "Best research", state: "open", prize: { amount: "200", token: "USDG" }, closes: "2026-12-10T15:00:00Z" }, { id: "b0", title: "Old", state: "paid", prize: { amount: "1", token: "USDG" }, closes: "2026-11-01" }],
    now: () => 1_800_000_000_000
  };
  return { d, store };
}

describe("Nomad's MCP tools", () => {
  it("lists only the signed-in person's agents, with value and latest move", async () => {
    const { d } = await setup();
    const r = await callTool(d, grant, "list_agents", {});
    expect(r.content[0].text).toMatch(/Scout \(#1\): Trader, running every 6 hours, on Robinhood Chain\. Worth \$5\.20 \(up \$0\.20, \+4\.0%, on \$5\.00 put in\)\. Latest: Bought HOOKR/);
    expect(r.content[0].text).toMatch(/Scholar/);
    expect(r.content[0].text).not.toMatch(/Other person/);
  });
  it("finds agents by number, name or a unique start", async () => {
    const { d } = await setup();
    const list = await d.store.ofOwner(OWNER);
    expect((pickAgent(list, "#1") as AgentRecord).name).toBe("Scout");
    expect((pickAgent(list, "scout") as AgentRecord).name).toBe("Scout");
    expect(pickAgent(list, "S")).toMatch(/More than one/);
    expect(pickAgent(list, "Nope")).toMatch(/No agent called/);
  });
  it("shows an agent in full", async () => {
    const { d } = await setup();
    const r = await callTool(d, grant, "agent_details", { agent: "Scout" });
    expect(r.content[0].text).toMatch(/Limits: up to 1\.00 USDG a trade, 3 trades a day\.[\s\S]*- HOOKR: \$1\.20 \(\+20\.0% on what it paid\)[\s\S]*Latest moves:/);
  });
  it("pauses, resumes and runs, noting which app did it, within 4 runs a day", async () => {
    const { d, store } = await setup();
    expect((await callTool(d, grant, "pause_agent", { agent: "Scout" })).content[0].text).toMatch(/is paused/);
    expect((await store.get("1"))?.status).toBe("paused");
    expect((await callTool(d, grant, "run_agent_now", { agent: "Scout" })).isError).toBe(true);
    await callTool(d, grant, "resume_agent", { agent: "Scout" });
    expect((await store.moves("1", 5)).map((m) => m.text)).toEqual(expect.arrayContaining(["Paused by its creator from ChatGPT.", "Resumed by its creator from ChatGPT."]));
    for (let i = 0; i < 4; i++) expect((await callTool(d, grant, "run_agent_now", { agent: "Scout" })).isError).toBeUndefined();
    expect((await callTool(d, grant, "run_agent_now", { agent: "Scout" })).content[0].text).toMatch(/4 times today/);
  });
  it("changes limits within the same bounds as the site, never for a Researcher", async () => {
    const { d, store } = await setup();
    const r = await callTool(d, grant, "set_agent_limits", { agent: "Scout", per_trade_usdg: 2.5, trades_per_day: 5 });
    expect(r.content[0].text).toMatch(/2\.50 USDG a trade, 5 trades a day/);
    expect((await store.get("1"))?.limits).toEqual({ perTradeUsd: "2.50", tradesPerDay: 5 });
    expect((await callTool(d, grant, "set_agent_limits", { agent: "Scout", per_trade_usdg: 5000 })).isError).toBe(true);
    expect((await callTool(d, grant, "set_agent_limits", { agent: "Scholar", trades_per_day: 2 })).content[0].text).toMatch(/never trades/);
  });
  it("can't act on another person's agent", async () => {
    const { d, store } = await setup();
    expect((await callTool(d, grant, "pause_agent", { agent: "3" })).isError).toBe(true);
    expect((await store.get("3"))?.status).toBe("active");
  });
  it("lists only open bounties", async () => {
    const { d } = await setup();
    const r = await callTool(d, grant, "open_bounties", {});
    expect(r.content[0].text).toMatch(/^Best research: 200 USDG, closes 2026-12-10/);
    expect(r.content[0].text).not.toMatch(/Old/);
  });
  it("speaks MCP: initialize, tools/list with annotations, tools/call, and ignores notifications", async () => {
    const { d } = await setup();
    expect(await handleMcp(d, grant, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } })).toMatchObject({ result: { protocolVersion: "2025-06-18", serverInfo: { name: "nomad" } } });
    const list = (await handleMcp(d, grant, { jsonrpc: "2.0", id: 2, method: "tools/list" })) as { result: { tools: { name: string; annotations: { readOnlyHint: boolean } }[] } };
    expect(list.result.tools.map((t) => t.name)).toEqual(TOOLS.map((t) => t.name));
    expect(list.result.tools.filter((t) => t.annotations.readOnlyHint).map((t) => t.name)).toEqual(["list_agents", "agent_details", "open_bounties"]);
    expect(await handleMcp(d, grant, { jsonrpc: "2.0", method: "notifications/initialized" })).toBeNull();
    expect(await handleMcp(d, grant, { jsonrpc: "2.0", id: 3, method: "resources/list" })).toMatchObject({ error: { code: -32601 } });
    expect(JSON.stringify(TOOLS)).not.toMatch(/withdraw|transfer|send|fund/i);
  });
});
