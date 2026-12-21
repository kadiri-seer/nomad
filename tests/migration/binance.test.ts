import { describe, expect, it } from "vitest";
import { applyKnownServerProfile, knownServerId } from "@nomad/adapters";
import type { Tool } from "@nomad/schema";

const remote = (url: string): Tool => ({ name: "binance", kind: "mcp", mcp: { transport: "http", url, args: [], headers: {}, env: {} } }) as unknown as Tool;

describe("Binance's agent server", () => {
  it("recognises the hosted server and ignores look-alikes", () => {
    expect(knownServerId(remote("https://agent.binance.com/mcp/agentic"))).toBe("binance");
    for (const u of ["http://agent.binance.com/mcp/agentic", "https://agent.binance.com.evil.example/mcp/agentic", "https://agent.binance.com/mcp", "https://binance.com/mcp/agentic", "https://agent.binance.com:8443/mcp/agentic"]) expect(knownServerId(remote(u)), u).toBeNull();
  });
  it("says the sign-in stays behind and the sub-account can't withdraw", () => {
    const r = applyKnownServerProfile(remote("https://agent.binance.com/mcp/agentic"), "Codex");
    expect(r.notes.map((n) => n.message).join("\\n")).toMatch(/no withdrawal permission/);
    expect(r.manualSteps.join("\\n")).toMatch(/connect Binance again on Codex/);
  });
});
