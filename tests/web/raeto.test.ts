import { describe, expect, it } from "vitest";
import { MemoryRedis } from "../../apps/web/lib/redis";
import { raetoAccounts, RaetoNotLinked } from "../../apps/web/lib/server/raeto-account";
import { raetoAi } from "../../apps/web/lib/server/raeto-ai";
import { raetoAiAction } from "../../apps/web/lib/raeto/shared";

const SECRET = `0x${"42".repeat(32)}` as const;
type Req = { url: string; init?: { method?: string; headers?: Record<string, string>; body?: string } };

describe("Raeto for hosted agents' AI", () => {
  it("connects a creator on Raeto's page (registered client, PKCE), keeps the token sealed, and reads the balance", async () => {
    const asked: Req[] = [];
    let meStatus = 200;
    const fetchImpl = (async (url: string, init?: Req["init"]) => {
      asked.push({ url, init });
      if (url.endsWith("/oauth/register")) return new Response(JSON.stringify({ client_id: "nomad-client" }), { status: 201 });
      if (url.endsWith("/oauth/token")) return new Response(JSON.stringify({ access_token: "rt_secret_token", token_type: "bearer" }));
      if (url.endsWith("/v1/me")) return new Response(JSON.stringify({ account: { balanceUsd: 12.5 } }), { status: meStatus });
      return new Response("{}", { status: 404 });
    }) as unknown as typeof fetch;
    const redis = new MemoryRedis();
    const r = raetoAccounts({ redis, secret: SECRET, fetchImpl });
    const owner = "0x00000000000000000000000000000000000a11ce";
    const url = new URL(await r.start(owner, r.redirectFor("https://www.thenomad.website")));
    expect(url.origin + url.pathname).toBe("https://raeto.cc/authorize");
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ response_type: "code", client_id: "nomad-client", redirect_uri: "https://www.thenomad.website/api/raeto/callback", scope: "credits", code_challenge_method: "S256" });
    await expect(r.token(owner)).rejects.toBeInstanceOf(RaetoNotLinked);
    await r.finish(url.searchParams.get("state")!, "code-1");
    const tokenReq = new URLSearchParams(asked.find((a) => a.url.endsWith("/oauth/token"))!.init!.body);
    expect(tokenReq.get("code_verifier")).toMatch(/^[\w-]{40,}$/);
    expect(await r.token(owner)).toBe("rt_secret_token");
    // Sealed: the token is not in the store in the clear.
    expect(JSON.stringify(await redis.cmd(["GET", `nomad:raeto:cred:${owner}`]))).not.toContain("rt_secret_token");
    expect(await r.status(owner)).toEqual({ linked: true, broken: false, balanceUsd: 12.5 });
    // A state works once.
    await expect(r.finish(url.searchParams.get("state")!, "code-1")).rejects.toThrow(/expired/);
    // Raeto refusing the token: it needs connecting again.
    meStatus = 401;
    expect(await r.status(owner)).toMatchObject({ linked: true, broken: true });
    await expect(r.token(owner)).rejects.toThrow(/Connect Raeto again/);
    await r.unlink(owner);
    expect(await r.status(owner)).toEqual({ linked: false, broken: false, balanceUsd: null });
  });

  it("answers through the OpenAI-compatible API, using tools, on the creator's token and model", async () => {
    const bodies: Record<string, unknown>[] = [];
    let round = 0;
    const fetchImpl = (async (_url: string, init?: Req["init"]) => {
      const b = JSON.parse(init!.body!) as Record<string, unknown>;
      bodies.push({ ...b, auth: init!.headers!.authorization });
      round++;
      if (round === 1) return new Response(JSON.stringify({ choices: [{ message: { content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "price", arguments: '{"symbol":"NVDA"}' } }] } }] }));
      return new Response(JSON.stringify({ choices: [{ message: { content: "NVDA is 180. SUMMARY: done." } }] }));
    }) as unknown as typeof fetch;
    const ai = raetoAi("rt_token", "raeto/auto:cheap", { fetchImpl });
    const ran: unknown[] = [];
    const kit = { declarations: async () => [{ name: "price", description: "A price.", parameters: { type: "object", properties: { symbol: { type: "string" } } } }], call: async (_n: string, a: unknown) => (ran.push(a), "180"), used: () => ["Stoa"], calls: () => [] };
    const r = await ai.withTools("What is NVDA?", "Be brief.", kit as never);
    expect(r).toMatchObject({ text: "NVDA is 180. SUMMARY: done.", used: ["Stoa"], model: "raeto/auto:cheap" });
    expect(ran).toEqual([{ symbol: "NVDA" }]);
    expect(bodies[0]).toMatchObject({ model: "raeto/auto:cheap", auth: "Bearer rt_token", tool_choice: "auto" });
    expect((bodies[1].messages as { role: string }[]).map((m) => m.role)).toEqual(["system", "user", "assistant", "tool"]);
    expect(ai.name).toBe("Raeto (raeto/auto:cheap)");
  });

  it("says why when Raeto refuses, and reports a refused token", async () => {
    let refused = 0;
    const broke = raetoAi("t", "raeto/auto", { fetchImpl: (async () => new Response("{}", { status: 402 })) as unknown as typeof fetch });
    expect(await broke.ask("q", "s")).toBeNull();
    expect(broke.problem()).toMatch(/credits or the limit set for Nomad ran out/);
    const gone = raetoAi("t", "raeto/auto", { fetchImpl: (async () => new Response("{}", { status: 401 })) as unknown as typeof fetch, onUnauthorized: () => void refused++ });
    expect(await gone.ask("q", "s")).toBeNull();
    expect(refused).toBe(1);
    expect(raetoAiAction(null)).toBe("run its ai on nomad's");
  });
});
