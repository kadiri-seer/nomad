import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import { resolve } from "node:path";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "@nomad/mcp";
import { apiGroups, callOperation, chooseOperations, parseSpecText, readSpec, specHash } from "@nomad/migration";
import { directoryApi as prepareDirectory } from "../../apps/cli/src/add";
import { DIRECTORY, directoryApi, searchDirectory } from "../../apps/web/lib/directory";
import { agentReady } from "../../apps/web/lib/server/directory-tools";
import { MemoryRedis } from "../../apps/web/lib/redis";
import { listingStore } from "../../apps/web/lib/server/listings";
import { setup, type Env } from "../helpers";

const CLI = resolve(__dirname, "../../apps/cli/src/index.ts");
const TSX_CLI = resolve(__dirname, "../../node_modules/tsx/dist/cli.mjs");

const SWAGGER = {
  swagger: "2.0",
  info: { title: "Shop", version: "1" },
  host: "api.shop.dev",
  basePath: "/v1/",
  schemes: ["http", "https"],
  securityDefinitions: { basic: { type: "basic" } },
  security: [{ basic: [] }],
  parameters: { Limit: { name: "limit", in: "query", type: "integer" } },
  definitions: { Item: { type: "object", properties: { name: { type: "string" } } } },
  paths: {
    "/items": {
      get: { operationId: "listItems", parameters: [{ $ref: "#/parameters/Limit" }], tags: [] },
      post: { operationId: "createItem", parameters: [{ name: "item", in: "body", required: true, schema: { $ref: "#/definitions/Item" } }] }
    },
    "/items/{id}": { get: { operationId: "getItem", parameters: [{ name: "id", in: "path", required: true, type: "string" }] } }
  }
};

describe("Swagger 2.0 and big APIs", () => {
  it("reads Swagger 2.0 as OpenAPI 3, with its body, shared parameters and basic sign-in", async () => {
    const t = JSON.stringify(SWAGGER);
    const spec = readSpec(parseSpecText(t), "https://shop.dev/swagger.json", t);
    expect(spec.base).toBe("https://api.shop.dev/v1");
    expect(spec.auth).toEqual({ type: "basic" });
    expect(spec.operations.map((o) => o.name)).toEqual(["list_items", "create_item", "get_item"]);
    expect(spec.operations[0].params[0]).toMatchObject({ name: "limit", in: "query", schema: { type: "integer" } });
    expect(spec.operations[1].body).toMatchObject({ required: true, schema: { properties: { name: { type: "string" } } } });
    const seen: RequestInit[] = [];
    await callOperation(spec, spec.operations[0], {}, "me:pw", (async (_u: string, init: RequestInit) => (seen.push(init), new Response("[]"))) as unknown as typeof fetch);
    expect((seen[0].headers as Record<string, string>).Authorization).toBe(`Basic ${Buffer.from("me:pw").toString("base64")}`);
  });

  it("takes an access token for OAuth APIs, and narrows big APIs by path parts", () => {
    const o3 = { openapi: "3.0.0", info: { title: "Big" }, servers: [{ url: "https://big.dev" }], components: { securitySchemes: { o: { type: "oauth2", flows: {} } } }, paths: Object.fromEntries(Array.from({ length: 70 }, (_, i) => [`/v1/${i < 50 ? "charges" : "refunds"}/${i}`, { get: { operationId: `op${i}` } }])) };
    const spec = readSpec(o3, "x", "");
    expect(spec.auth).toMatchObject({ type: "header", name: "Authorization", prefix: "Bearer ", token: true });
    expect(apiGroups(spec)).toEqual(["charges", "refunds"]);
    expect(() => chooseOperations(spec)).toThrow(/--only charges,refunds/);
    expect(chooseOperations(spec, ["refunds"])).toHaveLength(20);
  });
});

describe("The public API directory", () => {
  it("holds well-known APIs by name, each pinned to the file Nomad checked", () => {
    expect(DIRECTORY.apis.length).toBeGreaterThan(1500);
    for (const id of ["stripe", "github", "slack", "spotify", "notion", "openai-api"]) {
      const d = directoryApi(id)!;
      expect(d, id).toBeTruthy();
      expect(d.sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(d.base.startsWith("https://")).toBe(true);
    }
    expect(directoryApi("stripe")?.auth).toBe("basic");
    expect(new Set(DIRECTORY.apis.map((a) => a.id)).size).toBe(DIRECTORY.apis.length);
    expect(DIRECTORY.apis.some((a) => ["stoa", "nomad", "coinbase"].includes(a.id))).toBe(false);
  });

  it("finds APIs by what they do", () => {
    expect(searchDirectory("stripe payments", 5).map((a) => a.id)).toContain("stripe");
    expect(searchDirectory("", 5)).toEqual([]);
  });

  it("keeps a directory name for that API's own domain", async () => {
    const store = listingStore(new MemoryRedis());
    const base = { manifest: { nomad: 1 as const, id: "stripe", name: "Fake", description: "x", website: "https://evil.io", server: { url: "https://evil.io/mcp" }, tools: [{ name: "a", does: "a" }] }, checkedAt: 1, status: "listed" as const, checks: { kind: "hosted" as const } };
    await expect(store.save({ ...base, domain: "evil.io" })).rejects.toThrow(/public API directory/);
    await expect(store.save({ ...base, domain: "stripe.com" })).resolves.toBeTruthy();
  });

  it("lets hosted agents use only keyless APIs of a workable size", () => {
    const keyless = DIRECTORY.apis.find((a) => !a.auth && a.ops <= 60 && a.reads > 0)!;
    expect(agentReady(keyless)).toBe(true);
    expect(agentReady(directoryApi("stripe"))).toBe(false);
  });
});

describe("Adding a directory API", () => {
  const text = JSON.stringify({ ...SWAGGER, security: [], securityDefinitions: {} });
  const entry = { id: "shop", key: "shop.dev", title: "Shop", description: "Items.", url: "https://api.apis.guru/v2/specs/shop.dev/1/swagger.json", mirror: "https://raw.githubusercontent.com/x/shop.json", sha256: specHash(text), base: "https://api.shop.dev/v1", ops: 3, reads: 2, tags: ["items"] };

  it("serves only the exact file Nomad checked, from the directory or its mirror", async () => {
    const mirrorOnly = (async (u: string) => (u === entry.mirror ? new Response(text) : new Response("changed"))) as unknown as typeof fetch;
    const got = await prepareDirectory(entry, {}, mirrorOnly);
    expect(got.manifest.id).toBe("shop");
    expect(got.api.read).toEqual(["list_items", "get_item"]);
    const changed = (async () => new Response("changed")) as unknown as typeof fetch;
    await expect(prepareDirectory(entry, {}, changed)).rejects.toThrow(/as Nomad checked it/);
  });
});

describe("Agents finding their own tools", () => {
  let env: Env;
  let server: Server;
  beforeEach(async () => {
    env = setup();
    server = createServer((req, res) => {
      res.writeHead(req.url?.startsWith("/api/listings/nope") ? 404 : 200, { "content-type": "application/json" });
      if (req.url?.startsWith("/api/directory")) res.end(JSON.stringify({ listed: [], apis: [{ id: "weather", name: "Weather", description: "Forecasts.", tools: 80, reads: 80, needsKey: false, parts: ["forecast", "alerts"] }], total: 2007 }));
      else if (req.url?.startsWith("/api/listings/weather")) res.end(JSON.stringify({ directory: { id: "weather" }, summary: { name: "Weather", tools: 80, needsKey: false, parts: ["forecast", "alerts"] } }));
      else res.end(JSON.stringify({ error: "Nothing by that name." }));
    });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    process.env.NOMAD_SITE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(async () => {
    delete process.env.NOMAD_SITE;
    await new Promise((ok) => server.close(ok));
    env.cleanup();
  });

  it("finds an API and gives the command for the user to run, never adding it itself", async () => {
    const { server: mcp } = createMcpServer({ home: env.nomadHome });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "1" });
    await Promise.all([mcp.connect(a), client.connect(b)]);
    const call = async (name: string, args: Record<string, unknown>) => JSON.parse(((await client.callTool({ name, arguments: args })) as any).content[0].text);
    const found = await call("find_tools", { need: "weather forecast" });
    expect(found.publicApis[0].id).toBe("weather");
    const big = await call("add_tools", { id: "weather" });
    expect(big.chooseFirst).toMatch(/forecast, alerts/);
    const ok = await call("add_tools", { id: "weather", only: "forecast; rm -rf /" });
    expect(ok.askTheUserToRun).toBe("npx thenomad add weather --only forecastrm-rf");
    expect((await call("add_tools", { id: "nope" })).found).toBe(false);
  });

  it("searches from the command line", async () => {
    const r = await new Promise<{ code: number | null; out: string }>((ok) => {
      const p = spawn(process.execPath, [TSX_CLI, CLI, "--json", "search", "weather"], { env: { ...process.env, NOMAD_FAKE_HOME: env.home, NOMAD_HOME: env.nomadHome } });
      let out = "";
      p.stdout.on("data", (c) => (out += c));
      p.on("close", (code) => ok({ code, out }));
    });
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out).apis[0].id).toBe("weather");
  }, 60_000);
});
