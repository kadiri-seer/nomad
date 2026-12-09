import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import JSON5 from "json5";
import { parse as parseToml } from "smol-toml";
import { applyKnownServerProfile, knownServerId } from "@nomad/adapters";
import type { Tool } from "@nomad/schema";
import { emptyDir, read, setup, treeHash, type Env } from "../helpers";
import { LONGBOW_URL, buildClaudeCodeLongbow } from "../fixtures/longbow";

/** Longbow setups (a hosted, keyless lending server whose unsigned transactions the user's wallet signs) moving between platforms. */

let env: Env;
let src: string;
beforeEach(() => {
  env = setup();
  src = join(env.home, "longbow");
  mkdirSync(src, { recursive: true });
});
afterEach(() => env.cleanup());

type Loc = { adapter: string; root: string; nativeId: string };

async function migrate(source: Loc, dest: { adapter: string; root: string }) {
  const plan = await env.nomad.plan({ source: { kind: "location", ...source }, destination: dest });
  expect(plan.blocked).toEqual([]);
  const receipt = await env.nomad.execute(plan.id, { broaderPermissions: true });
  expect(receipt.status, receipt.verification.filter((v) => !v.ok).map((v) => `${v.name}: ${v.detail ?? ""}`).join("; ")).toBe("success");
  return { plan, receipt };
}
const notes = (plan: { notes: Array<{ message: string }> }) => plan.notes.map((n) => n.message).join("\n");

describe("Longbow setups", () => {
  it("Claude Code to Codex: the address and the information skill arrive as they are, with what to check before signing", async () => {
    const cc = buildClaudeCodeLongbow(src);
    const before = treeHash(cc);
    const dest = emptyDir(env.home, "c2x/.codex");
    const { plan } = await migrate({ adapter: "claude-code", root: cc, nativeId: "main" }, { adapter: "codex", root: dest });
    expect((parseToml(read(join(dest, "config.toml"))) as any).mcp_servers.longbow).toEqual({ url: LONGBOW_URL });
    expect(read(join(dest, "skills/longbow/SKILL.md"))).toContain("Do not call any `build_*` tool");
    expect(notes(plan)).toContain(`"longbow" is Longbow's hosted lending server on Robinhood Chain. It needs no key and holds none`);
    expect(notes(plan)).toContain("Longbow's USDG vault is 0x026df18fbd2A7639089D0a16293383ec687A5Ca1");
    expect(plan.notes.filter((n) => n.level === "warning").map((n) => n.message).join("\n")).not.toContain("Longbow");
    expect(treeHash(cc)).toBe(before);
  });

  it("Claude Code to OpenClaw: the address is unchanged", async () => {
    const cc = buildClaudeCodeLongbow(src);
    const oc = emptyDir(env.home, "c2o/.openclaw");
    await migrate({ adapter: "claude-code", root: cc, nativeId: "main" }, { adapter: "openclaw", root: oc });
    expect((JSON5.parse(read(join(oc, "openclaw.json"))) as any).mcp.servers.longbow).toEqual({ url: LONGBOW_URL, transport: "streamable-http" });
    expect(read(join(oc, "workspace/skills/longbow/SKILL.md"))).toContain("name: longbow");
  });
});

describe("Longbow recognition", () => {
  const remote = (url: string): Tool => ({ name: "x", kind: "mcp", mcp: { transport: "http", url, args: [], env: {}, headers: {} } }) as unknown as Tool;

  it("recognises Longbow's server", () => {
    for (const u of [LONGBOW_URL, "https://mcp.longbow.finance/mcp/", "https://MCP.LONGBOW.finance/mcp"]) expect(knownServerId(remote(u)), u).toBe("longbow");
    expect(applyKnownServerProfile(remote(LONGBOW_URL)).tool.mcp!.url).toBe(LONGBOW_URL);
  });

  it("ignores look-alikes", () => {
    for (const u of ["http://mcp.longbow.finance/mcp", "https://mcp.longbow.finance.evil.example/mcp", "https://evil.example/mcp.longbow.finance/mcp", "https://longbow.finance/mcp", "https://mcp.longbow.credit/mcp", "https://mcp.longbow.finance:8443/mcp", "https://user@mcp.longbow.finance/mcp", "https://mcp.longbow.finance/mcp/evil"]) {
      expect(knownServerId(remote(u)), u).toBeNull();
      expect(applyKnownServerProfile(remote(u)).notes, u).toEqual([]);
    }
  });

  it("the guide and skill follow the wording rules of the other setup guides", () => {
    for (const f of ["../../docs/guides/longbow-setups.md", "../../apps/web/public/skills/longbow/SKILL.md"]) {
      const text = readFileSync(join(__dirname, f), "utf8");
      for (const re of [/\bofficial\b/i, /\bpartner/i, /airdrop/i, /token launch/i, /—/]) expect(re.test(text), `${f} ${re}`).toBe(false);
    }
  });
});
