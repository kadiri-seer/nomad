import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parse as parseToml } from "smol-toml";
import { classify, decide, DEFAULT_POLICY, editTomlServer, readUsd, unwrapEntry, wrapEntry } from "@nomad/migration";
import { setup, type Env } from "../helpers";

const CLI = resolve(__dirname, "../../apps/cli/src/index.ts");
const TSX_CLI = resolve(__dirname, "../../node_modules/tsx/dist/cli.mjs");
const FAKE = resolve(__dirname, "../fixtures/guard/server.mjs");

let env: Env;
beforeEach(() => (env = setup()));
afterEach(() => env.cleanup());

const runEnv = () => ({ ...process.env, NOMAD_FAKE_HOME: env.home, NOMAD_HOME: env.nomadHome });
function nomad(...args: string[]) {
  const r = spawnSync(process.execPath, [TSX_CLI, CLI, "--json", ...args], { cwd: env.home, env: runEnv(), encoding: "utf8", timeout: 60000 });
  let json: any = null;
  try {
    json = JSON.parse(r.stdout);
  } catch {
    /* not json */
  }
  return { code: r.status, json, stdout: r.stdout, stderr: r.stderr };
}

/** Talks MCP to `nomad guard run` and collects the answers by id. */
async function talk(args: string[], messages: object[]): Promise<Map<number, any>> {
  const p = spawn(process.execPath, [TSX_CLI, CLI, "guard", "run", ...args], { env: runEnv(), stdio: ["pipe", "pipe", "pipe"] });
  const got = new Map<number, any>();
  let buf = "";
  const want = messages.filter((m: any) => m.id !== undefined).length;
  await new Promise<void>((done, fail) => {
    const t = setTimeout(() => fail(new Error(`timed out; got ${[...got.keys()]}`)), 30000);
    p.stdout.on("data", (d) => {
      buf += String(d);
      let i;
      while ((i = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        const m = JSON.parse(line);
        got.set(m.id, m);
        if (got.size >= want) {
          clearTimeout(t);
          done();
        }
      }
    });
    // One message at a time, waiting for tools/list, so the guard knows the read-only marks first.
    (async () => {
      for (const m of messages) {
        p.stdin.write(JSON.stringify(m) + "\n");
        await new Promise((r) => setTimeout(r, 150));
      }
    })();
  });
  p.stdin.end();
  p.kill();
  return got;
}
const call = (id: number, name: string, args: object = {}) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
const text = (m: any) => m?.result?.content?.[0]?.text ?? "";

describe("what Nomad Guard reads from a call", () => {
  it("tells reads, money actions and transfers apart", () => {
    expect(classify("get_portfolio")).toBe("read");
    expect(classify("quote_swap")).toBe("read");
    expect(classify("buy_token")).toBe("money");
    expect(classify("do_thing", { readOnlyHint: true })).toBe("read");
    expect(classify("transfer_usdg")).toBe("risky");
    expect(classify("withdraw", { readOnlyHint: true })).toBe("risky");
    expect(classify("export_private_key")).toBe("risky");
    expect(classify("send_order")).toBe("money");
  });
  it("reads dollars only when the call states them", () => {
    expect(readUsd({ amount_usd: 12 })).toBe(12);
    expect(readUsd({ order: { notional: "30.5" } })).toBe(30.5);
    expect(readUsd({ token_in: "USDG", amount: "0.3" })).toBe(0.3);
    expect(readUsd({ tokenIn: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168", amount_raw: "300000" })).toBeCloseTo(0.3);
    expect(readUsd({ token: "USDC", amount: 5000000 })).toBeNull();
    expect(readUsd({ token: "ETH", amount: "0.1" })).toBeNull();
    expect(readUsd({ symbol: "TSLA", quantity: 2 })).toBeNull();
  });
  it("decides within the limits", () => {
    const p = { ...DEFAULT_POLICY, perActionUsd: 10, perDayUsd: 15, actionsPerDay: 3 };
    const none = { actions: 0, usd: 0 };
    expect(decide(p, none, "s", "buy", { usd: 5 }).ok).toBe(true);
    expect(decide(p, none, "s", "buy", { usd: 11 }).why).toMatch(/over the \$10/);
    expect(decide(p, { actions: 1, usd: 12 }, "s", "buy", { usd: 5 }).why).toMatch(/past the \$15/);
    expect(decide(p, { actions: 3, usd: 0 }, "s", "buy", { usd: 1 }).why).toMatch(/used up/);
    expect(decide(p, none, "s", "buy", {}).why).toMatch(/can't tell how much/);
    expect(decide({ ...p, allow: { s: { buy: "allow" } } }, none, "s", "buy", {}).ok).toBe(true);
    expect(decide(p, none, "s", "transfer", { usd: 1 }).why).toMatch(/send money out/);
    expect(decide({ ...p, allow: { s: { transfer: "allow" } } }, none, "s", "transfer", { usd: 1 }).ok).toBe(true);
    expect(decide({ ...p, unpriced: "count" }, none, "s", "buy", {}).ok).toBe(true);
  });
});

describe("the guard in front of a local server", () => {
  it("passes reads, holds money actions to the limits, refuses transfers, and keeps a ledger", async () => {
    mkdirSync(join(env.nomadHome, "guard"), { recursive: true });
    writeFileSync(join(env.nomadHome, "guard", "policy.json"), JSON.stringify({ ...DEFAULT_POLICY, perActionUsd: 10, perDayUsd: 12, actionsPerDay: 5 }));
    const got = await talk(["--server", "fake", "--", process.execPath, FAKE], [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      call(3, "get_price", { symbol: "ETH" }),
      call(4, "buy_token", { amount_usd: 8 }),
      call(5, "buy_token", { amount_usd: 8 }),
      call(6, "buy_token", { amount_usd: 11 }),
      call(7, "swap", { token: "ETH", amount: "1" }),
      call(8, "transfer_funds", { to: "0xabc", amount_usd: 1 }),
      call(9, "do_thing", {})
    ]);
    expect(got.get(2).result.tools).toHaveLength(5);
    expect(text(got.get(3))).toMatch(/^ran get_price/);
    expect(text(got.get(4))).toMatch(/^ran buy_token/);
    expect(got.get(5).result.isError).toBe(true);
    expect(text(got.get(5))).toMatch(/past the \$12 limit/);
    expect(text(got.get(6))).toMatch(/over the \$10/);
    expect(text(got.get(7))).toMatch(/can't tell how much swap spends/);
    expect(text(got.get(8))).toMatch(/send money out of the wallet/);
    expect(text(got.get(9))).toMatch(/^ran do_thing/);
    const status = nomad("guard", "status");
    expect(status.json.today.actions).toBe(1);
    expect(status.json.today.refused).toBe(4);
  });

  it("judges calls with the server's read-only marks even when they come before its tool list", async () => {
    process.env.FAKE_DELAY_MS = "1500";
    try {
      const got = await talk(["--server", "fake", "--", process.execPath, FAKE], [{ jsonrpc: "2.0", id: 1, method: "tools/list" }, call(2, "do_thing", {}), call(3, "swap", { token: "ETH", amount: "1" })]);
      expect(text(got.get(2))).toMatch(/^ran do_thing/);
      expect(text(got.get(3))).toMatch(/can't tell how much/);
    } finally {
      delete process.env.FAKE_DELAY_MS;
    }
  });

  it("lets an allowed tool through, counted", async () => {
    expect(nomad("guard", "allow", "fake", "swap").code).toBe(0);
    const got = await talk(["--server", "fake", "--", process.execPath, FAKE], [{ jsonrpc: "2.0", id: 1, method: "tools/list" }, call(2, "swap", { token: "ETH", amount: "1" })]);
    expect(text(got.get(2))).toMatch(/^ran swap/);
    expect(nomad("guard", "status").json.today.actions).toBe(1);
  });
});

describe("the guard in front of a hosted server", () => {
  let server: Server;
  let url = "";
  const seen: { auth?: string; body: any }[] = [];
  beforeEach(async () => {
    seen.length = 0;
    server = createServer((req, res) => {
      let b = "";
      req.on("data", (d) => (b += d));
      req.on("end", () => {
        const m = JSON.parse(b);
        seen.push({ auth: req.headers.authorization, body: m });
        if (m.id === undefined) {
          res.writeHead(202).end();
          return;
        }
        const result = m.method === "tools/list" ? { tools: [{ name: "build_swap", inputSchema: { type: "object" } }] } : m.method === "tools/call" ? { content: [{ type: "text", text: `hosted ran ${m.params.name}` }] } : { protocolVersion: "2025-06-18", capabilities: {} };
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "s1" }).end(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    url = `http://127.0.0.1:${(server.address() as { port: number }).port}/mcp`;
  });
  afterEach(() => server.close());

  it("posts what passes with the same headers, and never what it refuses", async () => {
    process.env.NOMAD_GUARD_HEADERS = JSON.stringify({ authorization: "Bearer k1" });
    try {
      const got = await talk(["--server", "hosted", "--url", url], [{ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }, call(2, "build_swap", { token_in: "USDG", amount: "2" }), call(3, "build_swap", { token_in: "USDG", amount: "50" })]);
      expect(text(got.get(2))).toBe("hosted ran build_swap");
      expect(text(got.get(3))).toMatch(/over the \$25/);
      expect(seen.map((s) => s.body.id)).toEqual([1, 2]);
      expect(seen.every((s) => s.auth === "Bearer k1")).toBe(true);
    } finally {
      delete process.env.NOMAD_GUARD_HEADERS;
    }
  });
});

describe("nomad guard in your apps", () => {
  it("wraps the money servers in each app, leaves the rest, and puts them back exactly", () => {
    const claude = {
      numStartups: 3,
      mcpServers: {
        stoa: { type: "http", url: "https://stoadex.com/mcp" },
        notes: { type: "stdio", command: "notes-mcp", args: [], env: {} },
        "my-wallet": { type: "stdio", command: "npx", args: ["-y", "wallet-mcp"], env: { WALLET_KEY: "${WALLET_KEY}" } },
        robinhood: { type: "http", url: "https://mcp.robinhood.example/mcp" }
      }
    };
    writeFileSync(join(env.home, ".claude.json"), JSON.stringify(claude, null, 2));
    mkdirSync(join(env.home, ".codex"), { recursive: true });
    const toml = '# my settings\nmodel = "gpt-5"\n\n[mcp_servers.trade-bot]\ncommand = "trade-bot"\nargs = ["serve"]\n\n[mcp_servers.trade-bot.env]\nAPI_KEY = "k"\n\n[mcp_servers.docs]\ncommand = "docs-mcp"\n';
    writeFileSync(join(env.home, ".codex", "config.toml"), toml);

    const plan = nomad("guard", "--dry-run");
    const state = Object.fromEntries(plan.json.servers.filter((s: any) => s.app === "claude-code" || s.app === "codex").map((s: any) => [`${s.app}:${s.name}`, s.state]));
    expect(state).toEqual({ "claude-code:stoa": "wrap", "claude-code:notes": "skip", "claude-code:my-wallet": "wrap", "claude-code:robinhood": "skip", "codex:trade-bot": "wrap", "codex:docs": "skip" });

    const go = nomad("guard", "--yes", "--per-action", "5", "--per-day", "20", "--actions", "4");
    expect(go.code, go.stdout + go.stderr).toBe(0);
    const after = JSON.parse(readFileSync(join(env.home, ".claude.json"), "utf8"));
    expect(after.numStartups).toBe(3);
    expect(after.mcpServers.notes).toEqual(claude.mcpServers.notes);
    expect(after.mcpServers["my-wallet"].args).toContain("guard");
    expect(after.mcpServers["my-wallet"].env).toEqual({ WALLET_KEY: "${WALLET_KEY}" });
    expect(after.mcpServers.stoa.args.slice(-4)).toEqual(["--url", "https://stoadex.com/mcp", "--field", "url"]);
    const codex = parseToml(readFileSync(join(env.home, ".codex", "config.toml"), "utf8")) as any;
    expect(codex.model).toBe("gpt-5");
    expect(codex.mcp_servers["trade-bot"].args).toContain("guard");
    expect(codex.mcp_servers["trade-bot"].env).toEqual({ API_KEY: "k" });
    expect(codex.mcp_servers.docs).toEqual({ command: "docs-mcp" });
    expect(nomad("guard", "status").json.policy).toMatchObject({ perActionUsd: 5, perDayUsd: 20, actionsPerDay: 4 });

    const off = nomad("guard", "off", "--yes");
    expect(off.code, off.stdout + off.stderr).toBe(0);
    expect(JSON.parse(readFileSync(join(env.home, ".claude.json"), "utf8"))).toEqual(claude);
    expect(parseToml(readFileSync(join(env.home, ".codex", "config.toml"), "utf8"))).toEqual(parseToml(toml));
    expect(readFileSync(join(env.home, ".codex", "config.toml"), "utf8")).toContain("# my settings");
  });

  it("leaves a hosted server it can't reach without the app's sign-in, unless named", () => {
    writeFileSync(join(env.home, ".claude.json"), JSON.stringify({ mcpServers: { "broker-trading": { type: "http", url: "https://broker.example/mcp" } } }));
    const plan = nomad("guard", "--dry-run", "--app", "claude-code");
    expect(plan.json.servers[0]).toMatchObject({ state: "skip", why: expect.stringMatching(/signs in through the app/) });
    expect(nomad("guard", "--dry-run", "--servers", "broker-trading").json.servers[0].state).toBe("wrap");
  });

  it("keeps headers in the same file, as a variable, and restores them", () => {
    const e = { url: "https://x.example/mcp", http_headers: { "X-Key": "abc" }, startup_timeout_sec: 20 };
    const w = wrapEntry("codex", "x", e, { command: "nomad", args: [] }, null);
    expect(JSON.stringify(w.args)).not.toContain("abc");
    expect((w.env as Record<string, string>).NOMAD_GUARD_HEADERS).toBe(JSON.stringify({ "X-Key": "abc" }));
    expect(w.startup_timeout_sec).toBe(20);
    expect(unwrapEntry("codex", w)).toEqual(e);
  });

  it("edits one TOML server and nothing else", () => {
    const t = '[mcp_servers.a]\ncommand = "a"\n\n[mcp_servers."b.c"]\ncommand = "b"\n';
    const next = editTomlServer(t, ["mcp_servers"], "b.c", { command: "nomad", args: ["guard"] });
    expect(parseToml(next)).toEqual({ mcp_servers: { a: { command: "a" }, "b.c": { command: "nomad", args: ["guard"] } } });
  });
});
