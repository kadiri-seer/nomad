import { describe, expect, it } from "vitest";
import { applyKnownServerProfile, knownServerId } from "@nomad/adapters";
import type { Tool } from "@nomad/schema";

/** TensorGrid's MCP server (hosted, or the npm package through npx) as a setup moves between platforms. */
const remote = (url: string): Tool => ({ name: "tensorgrid", kind: "mcp", mcp: { transport: "http", url, args: [], headers: {}, env: {} } }) as unknown as Tool;
const local = (args: string[], env: Record<string, unknown> = {}): Tool => ({ name: "tensorgrid", kind: "mcp", mcp: { transport: "stdio", command: "npx", args, env, headers: {} } }) as unknown as Tool;

describe("TensorGrid's server", () => {
  it("recognises the hosted server and the npm package, and ignores look-alikes", () => {
    for (const u of ["https://mcp.tensorgrid.run/mcp", "https://mcp.tensorgrid.run/mcp/"]) expect(knownServerId(remote(u)), u).toBe("tensorgrid");
    for (const u of ["http://mcp.tensorgrid.run/mcp", "https://mcp.tensorgrid.run.evil.example/mcp", "https://tensorgrid.run/mcp", "https://mcp.tensorgrid.run:8443/mcp", "https://user@mcp.tensorgrid.run/mcp"]) {
      expect(knownServerId(remote(u)), u).toBeNull();
    }
    expect(knownServerId(local(["-y", "tensorgrid-mcp"]))).toBe("tensorgrid");
    expect(knownServerId(local(["-y", "tensorgrid-mcp@0.22.0"]))).toBe("tensorgrid");
    expect(knownServerId(local(["-y", "tensorgrid-mcp-evil"]))).toBeNull();
  });

  it("says the account and receipts stay with the wallet, and that a key has to be made again", () => {
    const hosted = applyKnownServerProfile(remote("https://mcp.tensorgrid.run/mcp"), "Codex");
    expect(hosted.notes.map((n) => n.message).join("\n")).toMatch(/belong to the wallet that paid, not to the app, so they are the same on Codex/);
    const withKey = applyKnownServerProfile(local(["-y", "tensorgrid-mcp"], { TENSORGRID_API_KEY: { secretRef: "env:TENSORGRID_API_KEY" } }), "Codex");
    expect(withKey.manualSteps.join("\n")).toMatch(/keys are never copied.*set TENSORGRID_API_KEY on Codex/);
    expect(withKey.manualSteps.join("\n")).toMatch(/needs Node\.js/);
  });
});
