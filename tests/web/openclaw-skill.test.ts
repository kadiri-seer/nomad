import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { createServer, type Server } from "node:http";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import type { AddressInfo } from "node:net";

const run = promisify(execFile);
const DIR = join(__dirname, "../../plugins/openclaw/thenomad");
const SCRIPT = join(DIR, "scripts/rhc.mjs");

let server: Server;
let origin = "";
const calls: { path: string; method: string; session?: string }[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      if (req.method === "GET" && req.url === "/api/bounties") {
        res.setHeader("content-type", "application/json");
        return res.end(
          JSON.stringify({
            bounties: [
              { id: "b1", title: "Pay a Stoa agent service", state: "open", prize: { amount: "40", token: "USDG" }, places: 5, opens: "2026-11-30", closes: "2026-12-10", entries: 30, handedIn: 24 },
              { id: "b0", title: "Old one", state: "paid", prize: { amount: "10", token: "USDG" } }
            ]
          })
        );
      }
      const m = JSON.parse(body || "{}");
      calls.push({ path: req.url ?? "", method: m.method, session: req.headers["mcp-session-id"] as string | undefined });
      if (m.method === "notifications/initialized") return res.writeHead(202).end();
      const reply = (result: unknown) => JSON.stringify({ jsonrpc: "2.0", id: m.id, result });
      if (m.method === "initialize") {
        res.setHeader("mcp-session-id", "s-1");
        res.setHeader("content-type", "application/json");
        return res.end(reply({ protocolVersion: "2025-06-18", capabilities: {} }));
      }
      if (m.method === "tools/list") {
        res.setHeader("content-type", "application/json");
        return res.end(
          reply({
            tools: [
              { name: "safety_check", description: "Checks a token.", inputSchema: { properties: { chain: {}, token: {} }, required: ["token"] } },
              { name: "build_swap", description: "Builds a swap to sign.", inputSchema: {} }
            ]
          })
        );
      }
      if (m.method === "tools/call") {
        // Answer as an event stream, as many hosted servers do.
        res.setHeader("content-type", "text/event-stream");
        return res.end(`event: message\ndata: ${reply({ content: [{ type: "text", text: `verdict ok for ${m.params.arguments.token}` }] })}\n\n`);
      }
      res.writeHead(400).end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

const rhc = (...args: string[]) => run(process.execPath, [SCRIPT, ...args], { env: { ...process.env, NOMAD_RHC_TEST_ORIGIN: origin } });
const rhcFails = async (...args: string[]) => {
  try {
    await rhc(...args);
  } catch (e) {
    return String((e as { stderr?: string }).stderr);
  }
  throw new Error("expected a failure");
};

describe("the OpenClaw skill", () => {
  it("has the frontmatter OpenClaw and ClawHub read", () => {
    const md = readFileSync(join(DIR, "SKILL.md"), "utf8");
    const front = md.split("---")[1];
    expect(front).toMatch(/^name: thenomad$/m);
    expect(front).toMatch(/^description: .{40,}$/m);
    const meta = JSON.parse(front.match(/^metadata: (.*)$/m)![1]);
    expect(meta.openclaw.requires.bins).toEqual(["node"]);
    expect(meta.openclaw.install[0]).toMatchObject({ kind: "node", package: "thenomad", bins: ["nomad"] });
    expect(md).toMatch(/\{baseDir\}\/scripts\/rhc\.mjs/);
    expect(md).not.toMatch(/—/);
  });

  it("lists apps, and shows only an app's read tools", async () => {
    expect((await rhc("apps")).stdout).toMatch(/^stoa {2}Stoa: swap router/m);
    const tools = (await rhc("tools", "stoa")).stdout;
    expect(tools).toMatch(/^safety_check\(chain\?, token\)\n {2}Checks a token\./);
    expect(tools).not.toMatch(/build_swap/);
  });

  it("calls a read tool over a session, reading an event-stream answer", async () => {
    calls.length = 0;
    expect((await rhc("call", "stoa", "safety_check", '{"chain":"robinhood","token":"0xabc"}')).stdout).toBe("verdict ok for 0xabc\n");
    expect(calls.map((c) => c.method)).toEqual(["initialize", "notifications/initialized", "tools/call"]);
    expect(calls[2]).toMatchObject({ path: "/stoa", session: "s-1" });
  });

  it("refuses tools that build transactions, unknown apps and bad arguments, without calling anything", async () => {
    calls.length = 0;
    expect(await rhcFails("call", "stoa", "build_swap")).toMatch(/not one of Stoa's read tools/);
    expect(await rhcFails("call", "evil", "x")).toMatch(/Unknown app "evil"/);
    expect(await rhcFails("call", "stoa", "safety_check", "not json")).toMatch(/must be JSON/);
    expect(await rhcFails("call", "stoa", "safety_check", "[1]")).toMatch(/JSON object/);
    expect(calls).toEqual([]);
  });

  it("lists open bounties with their places and counts", async () => {
    const out = (await rhc("bounties")).stdout;
    expect(out).toMatch(/Pay a Stoa agent service\n {2}40 USDG each for 5 winners\. Closes 2026-12-10 00:00 UTC\. 30 entered, 24 handed in\.\n {2}https:\/\/www\.thenomad\.website\/bounties\/b1/);
    expect(out).not.toMatch(/Old one/);
  });
});
