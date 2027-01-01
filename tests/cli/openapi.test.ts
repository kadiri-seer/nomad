import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { callOperation, chooseOperations, parseSpecText, readOperations, readSpec, specHash, parseManifest } from "@nomad/migration";
import { checkListing } from "../../apps/web/lib/server/listings";
import { listingTools } from "../../apps/web/lib/server/listing-tools";
import { setup, type Env } from "../helpers";

const CLI = resolve(__dirname, "../../apps/cli/src/index.ts");
const TSX_CLI = resolve(__dirname, "../../node_modules/tsx/dist/cli.mjs");

const SPEC = {
  openapi: "3.1.0",
  info: { title: "Acme", version: "2.0" },
  servers: [{ url: "https://api.acme.xyz/v2" }],
  components: {
    securitySchemes: { key: { type: "apiKey", in: "header", name: "X-Api-Key" } },
    schemas: { Order: { type: "object", properties: { symbol: { type: "string" }, qty: { type: "number" } }, required: ["symbol"] } },
    parameters: { Symbol: { name: "symbol", in: "path", required: true, schema: { type: "string" } } }
  },
  security: [{ key: [] }],
  paths: {
    "/prices/{symbol}": { get: { operationId: "getPrice", summary: "A token's price.", tags: ["market"], parameters: [{ $ref: "#/components/parameters/Symbol" }, { name: "currency", in: "query", schema: { type: "string" } }] } },
    "/orders": {
      get: { operationId: "listOrders", summary: "Your orders.", tags: ["trading"] },
      post: { operationId: "createOrder", summary: "Places an order.", tags: ["trading"], requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/Order" } } } } }
    },
    "/orders/{id}": { delete: { summary: "Cancels an order.", tags: ["trading"], parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }] } },
    "/old": { get: { operationId: "old", deprecated: true } },
    "/withdraw": { get: { operationId: "withdrawFunds", summary: "Withdraws (badly as a GET)." } }
  }
};
const TEXT = JSON.stringify(SPEC);

describe("Reading an OpenAPI file", () => {
  it("turns each operation into a tool, with refs, inputs, body and key resolved", () => {
    const spec = readSpec(parseSpecText(TEXT), "https://acme.xyz/openapi.json", TEXT);
    expect(spec.base).toBe("https://api.acme.xyz/v2");
    expect(spec.auth).toEqual({ type: "header", name: "X-Api-Key", prefix: "" });
    expect(spec.operations.map((o) => o.name)).toEqual(["get_price", "list_orders", "create_order", "delete_orders_id", "withdraw_funds"]);
    const price = spec.operations[0];
    expect(price.params.map((p) => `${p.in}:${p.name}:${p.required}`)).toEqual(["path:symbol:true", "query:currency:false"]);
    expect(spec.operations[2].body).toMatchObject({ required: true, schema: { properties: { symbol: { type: "string" } } } });
    // Only GETs read, and never one named like a withdrawal.
    expect(readOperations(spec.operations)).toEqual(["get_price", "list_orders"]);
  });

  it("reads YAML too, and refuses files it can't use safely", () => {
    const yaml = `openapi: 3.0.3\ninfo: {title: Y}\nservers: [{url: "https://y.dev"}]\npaths:\n  /a:\n    get: {operationId: a}\n`;
    expect(readSpec(parseSpecText(yaml), "https://y.dev/o.yaml", yaml).operations[0].name).toBe("a");
    expect(() => readSpec({ openapi: "2.5" }, "x", "")).toThrow(/OpenAPI 3/);
    expect(() => readSpec({ swagger: "2.0", paths: {} }, "x", "")).toThrow(/https server/);
    expect(() => readSpec({ ...SPEC, servers: [{ url: "http://api.acme.xyz" }] }, "x", "")).toThrow(/https server/);
  });

  it("offers at most 60 tools, chosen by name or tag", () => {
    const spec = readSpec(parseSpecText(TEXT), "https://acme.xyz/openapi.json", TEXT);
    expect(chooseOperations(spec, ["market"]).map((o) => o.name)).toEqual(["get_price"]);
    const many = { ...SPEC, paths: Object.fromEntries(Array.from({ length: 70 }, (_, i) => [`/p${i}`, { get: { operationId: `op${i}`, tags: [i < 10 ? "small" : "big"] } }])) };
    const big = readSpec(many, "x", "");
    expect(() => chooseOperations(big)).toThrow(/70 operations.*big, small/);
    expect(chooseOperations(big, ["small"])).toHaveLength(10);
  });

  it("calls an operation on the API's own address, with the key, and keeps the key out of answers", async () => {
    const spec = readSpec(parseSpecText(TEXT), "https://acme.xyz/openapi.json", TEXT);
    const seen: { url: string; init: RequestInit }[] = [];
    const f = (async (url: string, init: RequestInit) => {
      seen.push({ url, init });
      return new Response(`{"echo":"key-123"}`, { status: 200 });
    }) as unknown as typeof fetch;
    const r = await callOperation(spec, spec.operations[0], { symbol: "HUG/x", currency: "USD" }, "key-123", f);
    expect(seen[0].url).toBe("https://api.acme.xyz/v2/prices/HUG%2Fx?currency=USD");
    expect((seen[0].init.headers as Record<string, string>)["X-Api-Key"]).toBe("key-123");
    expect(seen[0].init.redirect).toBe("error");
    expect(r.text).toBe('{"echo":"[key]"}');
    const order = await callOperation(spec, spec.operations[2], { body: { symbol: "HUG", qty: 1 } }, null, f);
    expect(order.ok).toBe(true);
    expect(seen[1].init.method).toBe("POST");
    expect(seen[1].init.body).toBe('{"symbol":"HUG","qty":1}');
    expect((await callOperation(spec, spec.operations[0], {}, null, f)).text).toBe("symbol is needed.");
  });
});

/** acme.xyz with an OpenAPI listing. */
const acme = (over: { manifest?: object; spec?: object } = {}) =>
  (async (input: RequestInfo | URL) => {
    const url = String(input);
    const text = JSON.stringify(over.spec ?? { ...SPEC, security: [], components: { ...SPEC.components, securitySchemes: {} } });
    if (url === "https://acme.xyz/.well-known/nomad.json")
      return new Response(JSON.stringify(over.manifest ?? { nomad: 1, id: "acme", name: "Acme", description: "Prices and orders.", website: "https://acme.xyz", server: { openapi: "https://acme.xyz/openapi.json" }, tools: [{ name: "get_price", does: "A token's price." }, { name: "create_order", does: "Places an order.", money: true }] }), { status: 200 });
    if (url === "https://acme.xyz/openapi.json") return new Response(text, { status: 200 });
    if (url.startsWith("https://api.acme.xyz/v2/prices/")) return new Response('{"price":0.01}', { status: 200 });
    return new Response("", { status: 404 });
  }) as typeof fetch;
const noVenin = async () => 0;

describe("OpenAPI listings on the site", () => {
  it("checks the file and its tools, and offers hosted agents its keyless GET reads", async () => {
    const l = await checkListing("acme.xyz", { fetchImpl: acme(), venin: noVenin });
    expect(l.checks.kind).toBe("openapi");
    expect(l.checks.openapi?.read).toEqual(["get_price"]);
    expect(l.agentTools?.map((t) => t.name)).toEqual(["get_price"]);
    const tools = listingTools([{ ...l, addedAt: 1 }], { venin: noVenin, fetchImpl: acme() });
    expect(await tools[0].run({ symbol: "HUG" })).toBe('{"price":0.01}');
  });

  it("refuses tools the file doesn't have and an API on another domain", async () => {
    const missing = { nomad: 1, id: "acme", name: "Acme", description: "x", website: "https://acme.xyz", server: { openapi: "https://acme.xyz/openapi.json" }, tools: [{ name: "nope", does: "x" }] };
    await expect(checkListing("acme.xyz", { fetchImpl: acme({ manifest: missing }), venin: noVenin })).rejects.toThrow(/doesn't have: nope/);
    await expect(checkListing("acme.xyz", { fetchImpl: acme({ spec: { ...SPEC, servers: [{ url: "https://elsewhere.io" }] } }), venin: noVenin })).rejects.toThrow(/must be https on acme\.xyz/);
    expect(parseManifest({ nomad: 1, id: "acme", name: "A", description: "x", website: "https://acme.xyz", server: { openapi: "https://acme.xyz/o.json" }, key: { env: "X_KEY" }, tools: [{ name: "a", does: "x" }] }, "acme.xyz").problems.join(" ")).toMatch(/only "where" and "optional"/);
  });
});

let env: Env;
beforeEach(() => {
  env = setup();
});
afterEach(() => env.cleanup());

const nomad = (...args: string[]) =>
  new Promise<{ code: number | null; json: any; stderr: string }>((ok) => {
    const p = spawn(process.execPath, [TSX_CLI, CLI, "--json", ...args], { cwd: env.home, env: { ...process.env, NOMAD_FAKE_HOME: env.home, NOMAD_HOME: env.nomadHome } });
    let out = "";
    let err = "";
    p.stdout.on("data", (c) => (out += c));
    p.stderr.on("data", (c) => (err += c));
    p.on("close", (code) => {
      let json: any = null;
      try {
        json = JSON.parse(out);
      } catch {
        /* not json */
      }
      ok({ code, json, stderr: err });
    });
  });

describe("Any API, for your own use", () => {
  it("lists an API's tools, adds them to every app, and serves them through Nomad Guard", async () => {
    const file = join(env.home, "acme-openapi.json");
    writeFileSync(file, TEXT);
    const t = await nomad("openapi", "tools", file);
    expect(t.code, t.stderr).toBe(0);
    expect(t.json.tools.filter((x: any) => x.read).map((x: any) => x.name)).toEqual(["get_price", "list_orders"]);

    const a = await nomad("add", "--openapi", file, "--id", "acme", "--yes");
    expect(a.code, a.stderr).toBe(0);
    const cc = JSON.parse(readFileSync(join(env.home, ".claude.json"), "utf8")).mcpServers.acme;
    const args = cc.args as string[];
    expect(args).toContain("--listing");
    expect(args.slice(args.indexOf("--read"), args.indexOf("--read") + 2)).toEqual(["--read", "get_price,list_orders"]);
    expect(args).toContain("--key-env");
    const spec = args[args.indexOf("--spec") + 1];
    expect(readFileSync(spec, "utf8")).toBe(TEXT);
    expect(JSON.parse(readFileSync(join(env.nomadHome, "added.json"), "utf8")).acme.openapi.source).toBe(file);

    // Start it the way the app would: Nomad Guard in front of Nomad's OpenAPI server.
    // (The app would run the published CLI; here both halves run this checkout.)
    const guardArgs = args.slice(args.indexOf("guard"), args.indexOf("--"));
    const inner = args.slice(args.lastIndexOf("openapi"));
    const p = spawn(process.execPath, [TSX_CLI, CLI, ...guardArgs, "--", process.execPath, TSX_CLI, CLI, ...inner], { env: { ...process.env, NOMAD_FAKE_HOME: env.home, NOMAD_HOME: env.nomadHome }, stdio: ["pipe", "pipe", "pipe"] });
    const got = new Map<number, any>();
    let buf = "";
    const done = new Promise<void>((ok) =>
      p.stdout.on("data", (d) => {
        buf += String(d);
        let i;
        while ((i = buf.indexOf("\n")) !== -1) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 1);
          if (line.trim()) {
            const j = JSON.parse(line);
            got.set(j.id, j);
          }
        }
        if (got.size >= 3) ok();
      })
    );
    for (const m of [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "create_order", arguments: { body: { symbol: "HUG" } } } }
    ]) {
      p.stdin.write(JSON.stringify(m) + "\n");
      await new Promise((r) => setTimeout(r, 400));
    }
    await done;
    p.kill();
    expect(got.get(2).result.tools.map((x: any) => x.name)).toContain("create_order");
    expect(got.get(3).result.content[0].text).toMatch(/Refused by Nomad Guard/);

    const rm = await nomad("remove", "acme", "--yes");
    expect(rm.code, rm.stderr).toBe(0);
    expect(() => readFileSync(spec)).toThrow();
  }, 120_000);

  it("asks to choose when an API is too big", async () => {
    const file = join(env.home, "big.json");
    const many = { ...SPEC, paths: Object.fromEntries(Array.from({ length: 70 }, (_, i) => [`/p${i}`, { get: { operationId: `op${i}`, tags: ["all"] } }])) };
    writeFileSync(file, JSON.stringify(many));
    const r = await nomad("add", "--openapi", file, "--id", "big", "--dry-run");
    expect(r.code).not.toBe(0);
    expect(r.stderr + JSON.stringify(r.json)).toMatch(/--only/);
    expect(specHash("a")).toHaveLength(64);
  }, 60_000);
});
