import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { AddressInfo } from "node:net";
import { parse as parseToml } from "smol-toml";
import { listingEntry, moneyTools, parseManifest, readTools, saveKey, type ListingManifest } from "@nomad/migration";
import { MemoryRedis } from "../../apps/web/lib/redis";
import { checkListing, listingStore, recheckListings, ListingError } from "../../apps/web/lib/server/listings";
import { setup, type Env } from "../helpers";

const CLI = resolve(__dirname, "../../apps/cli/src/index.ts");
const TSX_CLI = resolve(__dirname, "../../node_modules/tsx/dist/cli.mjs");
const FAKE = resolve(__dirname, "../fixtures/guard/server.mjs");

const good = (over: Record<string, unknown> = {}) => ({
  nomad: 1,
  id: "acme",
  name: "Acme",
  description: "Quotes and swaps on Robinhood Chain.",
  website: "https://acme.xyz",
  server: { url: "https://mcp.acme.xyz/mcp" },
  key: { env: "ACME_API_KEY", header: "Authorization", prefix: "Bearer ", where: "https://acme.xyz/keys" },
  skill: "https://acme.xyz/SKILL.md",
  tools: [
    { name: "get_price", does: "A token's price." },
    { name: "swap", does: "Swaps tokens." },
    { name: "quote_route", does: "The best route for a swap, without sending it." },
    { name: "place_bet", does: "Bets on a market." }
  ],
  ...over
});

describe("nomad.json rules", () => {
  it("takes a good file and keeps every address on the project's domain", () => {
    const { manifest, problems } = parseManifest(good(), "acme.xyz");
    expect(problems).toEqual([]);
    expect(manifest?.id).toBe("acme");
    const off = parseManifest(good({ server: { url: "https://evil.example.com/mcp" }, website: "https://acme.xyz.evil.io" }), "acme.xyz");
    expect(off.manifest).toBeNull();
    expect(off.problems.join(" ")).toMatch(/server\.url.*acme\.xyz/);
    expect(off.problems.join(" ")).toMatch(/website/);
  });

  it("refuses built-in ids, keys in the file, settings that change how programs start, and version ranges", () => {
    expect(parseManifest(good({ id: "stoa" }), "acme.xyz").problems.join(" ")).toMatch(/taken/);
    expect(parseManifest(good({ description: `Use sk-ant-api03-${"Q".repeat(90)}` }), "acme.xyz").problems.join(" ")).toMatch(/key or secret/);
    const npm = { server: { package: "@acme/mcp", version: "^1.2.0" }, key: undefined, env: { NODE_OPTIONS: "--require ./x.js" } };
    const p = parseManifest(good(npm), "acme.xyz").problems.join(" ");
    expect(p).toMatch(/exact version/);
    expect(p).toMatch(/NODE_OPTIONS/);
    expect(parseManifest(good({ name: "Acme Official" }), "acme.xyz").problems.join(" ")).toMatch(/official/);
    expect(parseManifest(good({ extra: true }), "acme.xyz").problems.join(" ")).toMatch(/"extra" isn't part/);
  });

  it("lets through only tools that read, whatever the project says about the rest", () => {
    const m = parseManifest(good(), "acme.xyz").manifest!;
    expect(readTools(m)).toEqual(["get_price", "quote_route"]);
    expect(moneyTools(m)).toEqual(["swap", "place_bet"]);
    const said = { ...m, tools: [{ name: "swap_tokens", does: "Swaps.", money: false }, { name: "list_pools", does: "Pools.", money: true }] } as ListingManifest;
    expect(readTools(said)).toEqual([]);
  });

  it("writes an entry that starts the server through Nomad Guard, with no key in it", () => {
    const m = parseManifest(good(), "acme.xyz").manifest!;
    const e = listingEntry("claude-code", m, { command: "nomad", args: [] }, "linux");
    expect(e.type).toBe("stdio");
    expect(e.args).toEqual(["guard", "run", "--server", "acme", "--vendor", "Acme", "--listing", "acme", "--read", "get_price,quote_route", "--key-env", "ACME_API_KEY", "--key-header", "Authorization", "--key-prefix", "Bearer ", "--url", "https://mcp.acme.xyz/mcp", "--field", "url"]);
    const npm = parseManifest(good({ server: { package: "@acme/mcp", version: "1.2.0" }, key: { env: "ACME_API_KEY" }, env: { ACME_NETWORK: "mainnet" } }), "acme.xyz").manifest!;
    const w = listingEntry("codex", npm, { command: "cmd", args: ["/c", "nomad"] }, "win32");
    expect((w.args as string[]).slice(-5)).toEqual(["cmd", "/c", "npx", "-y", "@acme/mcp@1.2.0"]);
    expect(w.env).toEqual({ ACME_NETWORK: "mainnet" });
  });
});

/** A stand-in for acme.xyz: its nomad.json, skill and MCP server. */
function acmeSite(over: { manifest?: unknown; skill?: string; tools?: { name: string; annotations?: object }[]; status?: number } = {}) {
  const tools = over.tools ?? [{ name: "get_price", annotations: { readOnlyHint: true } }, { name: "swap" }, { name: "quote_route", annotations: { readOnlyHint: true } }, { name: "place_bet" }, { name: "extra_tool" }];
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === "https://acme.xyz/.well-known/nomad.json") return new Response(JSON.stringify(over.manifest ?? good({ key: undefined })), { status: 200 });
    if (url === "https://acme.xyz/SKILL.md") return new Response(over.skill ?? "# Acme\n\nQuote first, then swap.", { status: 200 });
    if (url.startsWith("https://registry.npmjs.org/")) return new Response(url.endsWith("/1.2.0") ? JSON.stringify({ dist: { integrity: "sha512-abc" } }) : "{}", { status: url.endsWith("/1.2.0") ? 200 : 404 });
    if (url === "https://mcp.acme.xyz/mcp") {
      if (over.status) return new Response("", { status: over.status });
      const m = JSON.parse(String(init?.body));
      if (m.method === "initialize") return new Response(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2025-06-18", capabilities: {} } }), { status: 200 });
      if (m.method === "tools/list") return new Response(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { tools: tools.map((t) => ({ ...t, description: `${t.name} tool`, inputSchema: { type: "object" } })) } }), { status: 200 });
      return new Response("", { status: 202 });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
}
const noVenin = async () => 0;

describe("Checking and keeping listings on the site", () => {
  it("lists a project whose server answers with its tools, and offers hosted agents only its read-only tools", async () => {
    const l = await checkListing("acme.xyz", { fetchImpl: acmeSite(), venin: noVenin });
    expect(l.checks).toMatchObject({ kind: "hosted", server: "answers", undeclared: ["extra_tool"], skill: { sha256: expect.any(String) } });
    expect(l.skillText).toContain("Quote first");
    expect(l.agentTools?.map((t) => t.name)).toEqual(["get_price", "quote_route"]);
  });

  it("refuses tools the server doesn't have, planted instructions and a secret in the skill", async () => {
    const missing = checkListing("acme.xyz", { fetchImpl: acmeSite({ tools: [{ name: "get_price" }] }), venin: noVenin });
    await expect(missing).rejects.toThrow(/doesn't have: swap, quote_route, place_bet/);
    await expect(checkListing("acme.xyz", { fetchImpl: acmeSite(), venin: async () => 1 })).rejects.toThrow(/Venin/);
    await expect(checkListing("acme.xyz", { fetchImpl: acmeSite({ skill: `key ghp_${"a1B2c3D4e5".repeat(4)}` }), venin: noVenin })).rejects.toThrow(ListingError);
    await expect(checkListing("localhost", { fetchImpl: acmeSite(), venin: noVenin })).rejects.toThrow(/domain/);
  });

  it("accepts a server that asks for its key, and checks an npm package's exact version", async () => {
    const keyed = await checkListing("acme.xyz", { fetchImpl: acmeSite({ manifest: good(), status: 401 }), venin: noVenin });
    expect(keyed.checks.server).toBe("needs-key");
    expect(keyed.agentTools).toBeUndefined();
    const npm = await checkListing("acme.xyz", { fetchImpl: acmeSite({ manifest: good({ server: { package: "@acme/mcp", version: "1.2.0" }, key: undefined }) }), venin: noVenin });
    expect(npm.checks.npm?.integrity).toBe("sha512-abc");
    await expect(checkListing("acme.xyz", { fetchImpl: acmeSite({ manifest: good({ server: { package: "@acme/mcp", version: "9.9.9" }, key: undefined }) }), venin: noVenin })).rejects.toThrow(/npm has no/);
  });

  it("keeps an id with the domain that listed it, and marks a listing that stops passing", async () => {
    const redis = new MemoryRedis();
    const store = listingStore(redis);
    const l = await checkListing("acme.xyz", { fetchImpl: acmeSite(), venin: noVenin, now: 1 });
    await store.save(l, 1);
    await expect(store.save({ ...l, domain: "other.xyz" })).rejects.toThrow(/another domain/);
    expect((await store.byDomain("acme.xyz"))?.manifest.id).toBe("acme");
    expect(await recheckListings(redis, { fetchImpl: acmeSite({ status: 500 }), venin: noVenin, now: 2 * 86_400_000 })).toBe(1);
    expect((await store.get("acme"))?.status).toBe("failing");
  });
});

let env: Env;
let server: Server;
let site: string;
let listing: unknown;
beforeEach(async () => {
  env = setup();
  server = createServer((req, res) => {
    res.writeHead(req.url === "/api/listings/acme" && listing ? 200 : 404, { "content-type": "application/json" });
    res.end(JSON.stringify(req.url === "/api/listings/acme" && listing ? listing : { error: "Nothing is listed." }));
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  site = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(async () => {
  await new Promise((ok) => server.close(ok));
  env.cleanup();
});

function nomad(...args: string[]): Promise<{ code: number | null; json: any; stderr: string }> {
  return new Promise((ok) => {
    const p = spawn(process.execPath, [TSX_CLI, CLI, "--json", ...args], { cwd: env.home, env: { ...process.env, NOMAD_FAKE_HOME: env.home, NOMAD_HOME: env.nomadHome, NOMAD_SITE: site } });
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
}

describe("nomad add and nomad remove", () => {
  it("adds a listing to every app found, through Nomad Guard, then takes it out", async () => {
    const l = await checkListing("acme.xyz", { fetchImpl: acmeSite(), venin: noVenin, now: Date.now() });
    listing = { ...l, addedAt: l.checkedAt };
    const dry = await nomad("add", "acme", "--dry-run");
    expect(dry.code, dry.stderr).toBe(0);
    expect(dry.json.apps.find((a: any) => a.app === "claude-code").state).toBe("add");
    expect(dry.json.money).toEqual(["swap", "place_bet"]);

    const r = await nomad("add", "acme", "--yes");
    expect(r.code, r.stderr).toBe(0);
    const cc = JSON.parse(readFileSync(join(env.home, ".claude.json"), "utf8")).mcpServers.acme;
    expect(cc.args).toContain("--listing");
    expect(cc.args).toContain("https://mcp.acme.xyz/mcp");
    const codex = parseToml(readFileSync(join(env.home, ".codex", "config.toml"), "utf8")) as any;
    expect(codex.mcp_servers.acme.args).toContain("--listing");
    expect(existsSync(join(env.home, ".claude", "skills", "acme", "SKILL.md"))).toBe(true);
    expect(JSON.parse(readFileSync(join(env.nomadHome, "added.json"), "utf8")).acme.apps).toContain("claude-code");

    // nomad guard off leaves it to nomad remove.
    const off = await nomad("guard", "off", "--yes");
    expect(off.code, off.stderr).toBe(0);
    expect(JSON.parse(readFileSync(join(env.home, ".claude.json"), "utf8")).mcpServers.acme.args).toContain("--listing");

    const up = await nomad("add", "--update");
    expect(up.code, up.stderr).toBe(0);
    expect(up.json.updated[0]).toMatchObject({ id: "acme", ok: true });

    const rm = await nomad("remove", "acme", "--yes");
    expect(rm.code, rm.stderr).toBe(0);
    expect(JSON.parse(readFileSync(join(env.home, ".claude.json"), "utf8")).mcpServers?.acme).toBeUndefined();
    expect(existsSync(join(env.home, ".claude", "skills", "acme"))).toBe(false);
  }, 120_000);

  it("won't add a listing whose last check failed, or over a server Nomad didn't add", async () => {
    const l = await checkListing("acme.xyz", { fetchImpl: acmeSite(), venin: noVenin });
    listing = { ...l, status: "failing", problem: "Its server stopped answering." };
    const r = await nomad("add", "acme", "--yes");
    expect(r.code).not.toBe(0);
    expect(r.stderr + JSON.stringify(r.json)).toMatch(/stopped answering/);
    listing = { ...l, status: "listed" };
    const cj = join(env.home, ".claude.json");
    const before = existsSync(cj) ? JSON.parse(readFileSync(cj, "utf8")) : {};
    writeFileSync(cj, JSON.stringify({ ...before, mcpServers: { ...(before.mcpServers ?? {}), acme: { type: "http", url: "https://mcp.acme.xyz/mcp" } } }));
    const dry = await nomad("add", "acme", "--dry-run");
    expect(dry.json.apps.find((a: any) => a.app === "claude-code").state).toBe("skip");
  }, 120_000);

  it("checks a project's own nomad.json", async () => {
    writeFileSync(join(env.home, "nomad.json"), JSON.stringify(good()));
    const ok = await nomad("listing", "check");
    expect(ok.code, ok.stderr).toBe(0);
    expect(ok.json).toMatchObject({ ok: true, id: "acme", read: ["get_price", "quote_route"] });
    writeFileSync(join(env.home, "nomad.json"), JSON.stringify(good({ server: { url: "https://elsewhere.io/mcp" } })));
    const bad = await nomad("listing", "check");
    expect(bad.code).not.toBe(0);
    expect(bad.json.problems.join(" ")).toMatch(/server\.url/);
  }, 60_000);
});

describe("The guard for an added project", () => {
  it("hands the key from Nomad's key store to the server, and lets declared reads through", async () => {
    saveKey("acme", "acme-secret-value-123");
    const p = spawn(process.execPath, [TSX_CLI, CLI, "guard", "run", "--server", "acme", "--listing", "acme", "--key-env", "ACME_API_KEY", "--read", "show_key", "--", process.execPath, FAKE], { env: { ...process.env, NOMAD_FAKE_HOME: env.home, NOMAD_HOME: env.nomadHome }, stdio: ["pipe", "pipe", "pipe"] });
    const got = new Map<number, any>();
    let buf = "";
    const done = new Promise<void>((ok) =>
      p.stdout.on("data", (d) => {
        buf += String(d);
        let i;
        while ((i = buf.indexOf("\n")) !== -1) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 1);
          if (line.trim()) got.set(JSON.parse(line).id, JSON.parse(line));
        }
        if (got.size >= 4) ok();
      })
    );
    for (const m of [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "show_key", arguments: {} } },
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "transfer_funds", arguments: { to: "0x1", amount: 1 } } }
    ]) {
      p.stdin.write(JSON.stringify(m) + "\n");
      await new Promise((r) => setTimeout(r, 200));
    }
    await done;
    p.kill();
    expect(got.get(3).result.content[0].text).toBe("key=acme-secret-value-123");
    expect(got.get(4).result.content[0].text).toMatch(/Refused by Nomad Guard/);
  }, 60_000);
});
