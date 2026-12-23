import { describe, expect, it } from "vitest";
import { applyKnownServerProfile, knownServerId } from "@nomad/adapters";
import type { Tool } from "@nomad/schema";

const remote = (url: string): Tool => ({ name: "ibkr", kind: "mcp", mcp: { transport: "http", url, args: [], headers: {}, env: {} } }) as unknown as Tool;

describe("Interactive Brokers' MCP server", () => {
  it("recognises IBKR's server and ignores look-alikes", () => {
    expect(knownServerId(remote("https://api.ibkr.com/v1/api/mcp-public"))).toBe("ibkr");
    expect(knownServerId(remote("https://api.ibkr.com/v1/api/mcp"))).toBe("ibkr");
    for (const u of ["http://api.ibkr.com/v1/api/mcp-public", "https://api.ibkr.com.evil.example/v1/api/mcp-public", "https://api.ibkr.com/v1/api/other", "https://ibkr.com/v1/api/mcp-public", "https://api.ibkr.com:8443/v1/api/mcp-public"]) expect(knownServerId(remote(u)), u).toBeNull();
  });
  it("says the sign-in stays behind and orders can be real", () => {
    const r = applyKnownServerProfile(remote("https://api.ibkr.com/v1/api/mcp-public"), "Cursor");
    expect(r.notes.map((n) => n.message).join("\\n")).toMatch(/real orders in the AI Partition/);
    expect(r.manualSteps.join("\\n")).toMatch(/connect IBKR again on Cursor/);
  });
});
