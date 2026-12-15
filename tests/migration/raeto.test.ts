import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import JSON5 from "json5";
import { parse as parseToml } from "smol-toml";
import { applyKnownServerProfile, knownServerId } from "@nomad/adapters";
import type { Tool } from "@nomad/schema";
import { emptyDir, read, setup, treeHash, type Env } from "../helpers";
import { FAKE_RAETO_SECRETS, RAETO_URL, buildClaudeCodeRaeto } from "../fixtures/raeto";

/** Raeto setups (a hosted server for models, payments and agent accounts, with a key) moving between platforms. Keys are fake. */

let env: Env;
let src: string;
beforeEach(() => {
  env = setup();
  src = join(env.home, "raeto");
  mkdirSync(src, { recursive: true });
});
afterEach(() => env.cleanup());

async function migrate(source: { adapter: string; root: string; nativeId: string }, dest: { adapter: string; root: string }) {
  const plan = await env.nomad.plan({ source: { kind: "location", ...source }, destination: dest });
  expect(plan.blocked).toEqual([]);
  const receipt = await env.nomad.execute(plan.id, { broaderPermissions: true });
  expect(receipt.status, receipt.verification.filter((v) => !v.ok).map((v) => `${v.name}: ${v.detail ?? ""}`).join("; ")).toBe("success");
  return { plan, receipt };
}
const allText = (dir: string): string => {
  if (!existsSync(dir)) return "";
  const out: string[] = [];
  const walk = (d: string) => {
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      if (statSync(p).isDirectory()) walk(p);
      else out.push(readFileSync(p, "utf8"));
    }
  };
  walk(dir);
  return out.join("\n");
};
const noLeak = (...texts: string[]) => {
  for (const t of texts) for (const s of FAKE_RAETO_SECRETS) expect(t.includes(s), "a Raeto key leaked").toBe(false);
};

describe("Raeto setups", () => {
  it("Claude Code to Codex: the address moves, the key stays behind and is read from RAETO_API_KEY", async () => {
    const cc = buildClaudeCodeRaeto(src);
    const before = treeHash(cc);
    const dest = emptyDir(env.home, "c2x/.codex");
    const { plan, receipt } = await migrate({ adapter: "claude-code", root: cc, nativeId: "main" }, { adapter: "codex", root: dest });
    expect((parseToml(read(join(dest, "config.toml"))) as any).mcp_servers.raeto).toEqual({ url: RAETO_URL, bearer_token_env_var: "RAETO_API_KEY" });
    const notes = plan.notes.map((n) => n.message).join("\n");
    expect(notes).toContain(`"raeto" is Raeto's hosted server`);
    expect(notes).toContain("The Raeto account belongs to the wallet that signed in, not to the app, so its balance, limits and history are the same on Codex.");
    expect(plan.manualSteps.join("\n")).toContain("Set RAETO_API_KEY to the key alone on Codex");
    noLeak(JSON.stringify(plan), JSON.stringify(receipt), allText(dest));
    expect(treeHash(cc)).toBe(before);
  });

  it("Claude Code to OpenClaw: the address arrives, the key is left out", async () => {
    const cc = buildClaudeCodeRaeto(src);
    const oc = emptyDir(env.home, "c2o/.openclaw");
    const { plan } = await migrate({ adapter: "claude-code", root: cc, nativeId: "main" }, { adapter: "openclaw", root: oc });
    expect((JSON5.parse(read(join(oc, "openclaw.json"))) as any).mcp.servers.raeto.url).toBe(RAETO_URL);
    noLeak(JSON.stringify(plan), allText(oc));
  });
});

describe("Raeto recognition", () => {
  const remote = (url: string): Tool => ({ name: "x", kind: "mcp", mcp: { transport: "http", url, args: [], env: {}, headers: {} } }) as unknown as Tool;
  it("recognises Raeto's server and ignores look-alikes", () => {
    for (const u of [RAETO_URL, "https://api.raeto.cc/mcp/", "https://API.RAETO.cc/mcp"]) expect(knownServerId(remote(u)), u).toBe("raeto");
    for (const u of ["http://api.raeto.cc/mcp", "https://api.raeto.cc.evil.example/mcp", "https://raeto.cc/mcp", "https://api.raeto.cc:8443/mcp", "https://user@api.raeto.cc/mcp", "https://api.raeto.cc/mcp/evil"]) {
      expect(knownServerId(remote(u)), u).toBeNull();
      expect(applyKnownServerProfile(remote(u)).notes, u).toEqual([]);
    }
    expect(applyKnownServerProfile(remote(RAETO_URL)).manualSteps.join("\n")).toContain("signs in to Raeto with your wallet (OAuth)");
  });
});
