import { describe, expect, it } from "vitest";
import { applyKnownServerProfile, knownServerId } from "@nomad/adapters";
import type { Tool } from "@nomad/schema";

/** Coinbase for Agents' MCP server (hosted, or the Coinbase CLI's `coinbase mcp`) as a setup moves between platforms. */
const remote = (url: string): Tool => ({ name: "coinbase", kind: "mcp", mcp: { transport: "http", url, args: [], headers: {}, env: {} } }) as unknown as Tool;
const local = (command: string, args: string[]): Tool => ({ name: "coinbase", kind: "mcp", mcp: { transport: "stdio", command, args, env: {}, headers: {} } }) as unknown as Tool;

describe("Coinbase for Agents' server", () => {
  it("recognises the hosted server and the Coinbase CLI, and ignores look-alikes", () => {
    expect(knownServerId(remote("https://agents.coinbase.com/mcp"))).toBe("coinbase");
    for (const u of ["http://agents.coinbase.com/mcp", "https://agents.coinbase.com.evil.example/mcp", "https://coinbase.com/mcp", "https://agents.coinbase.com:444/mcp"]) expect(knownServerId(remote(u)), u).toBeNull();
    expect(knownServerId(local("coinbase", ["mcp"]))).toBe("coinbase");
    expect(knownServerId(local("C:\\Users\\me\\AppData\\Roaming\\npm\\coinbase.cmd", ["mcp"]))).toBe("coinbase");
    expect(knownServerId(local("npx", ["-y", "@coinbase/coinbase-cli", "mcp"]))).toBe("coinbase");
    expect(knownServerId(local("coinbase", ["balance"]))).toBeNull();
  });

  it("says the sign-in or key stays behind and Coinbase's limits still apply", () => {
    const hosted = applyKnownServerProfile(remote("https://agents.coinbase.com/mcp"), "Codex");
    expect(hosted.notes.map((n) => n.message).join("\n")).toMatch(/spend limits and automatic stop.*still apply on Codex/);
    expect(hosted.manualSteps.join("\n")).toMatch(/connect Coinbase again on Codex/);
    const cli = applyKnownServerProfile(local("coinbase", ["mcp"]), "Codex");
    expect(cli.manualSteps.join("\n")).toMatch(/coinbase env live --key-file/);
  });
});
