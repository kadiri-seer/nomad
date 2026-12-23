import { describe, expect, it } from "vitest";
import { applyKnownServerProfile, knownServerId } from "@nomad/adapters";
import type { Tool } from "@nomad/schema";

const remote = (url: string): Tool => ({ name: "public", kind: "mcp", mcp: { transport: "http", url, args: [], headers: {}, env: {} } }) as unknown as Tool;
const local = (command: string, args: string[] = [], env: Record<string, unknown> = {}): Tool => ({ name: "public", kind: "mcp", mcp: { transport: "stdio", command, args, headers: {}, env } }) as unknown as Tool;

describe("Public's MCP server", () => {
  it("recognises the hosted and local servers and ignores look-alikes", () => {
    expect(knownServerId(remote("https://mcp.public.com/mcp"))).toBe("public-com");
    expect(knownServerId(local("uvx", ["publicdotcom-mcp-server"]))).toBe("public-com");
    expect(knownServerId(local("/usr/local/bin/publicdotcom-mcp-server"))).toBe("public-com");
    for (const u of ["http://mcp.public.com/mcp", "https://mcp.public.com.evil.example/mcp", "https://public.com/mcp", "https://mcp.public.com:8443/mcp"]) expect(knownServerId(remote(u)), u).toBeNull();
    expect(knownServerId(local("uvx", ["publicdotcom-mcp-server-evil"]))).toBeNull();
  });
  it("says the sign-in and key stay behind and orders are real", () => {
    const hosted = applyKnownServerProfile(remote("https://mcp.public.com/mcp"), "Codex");
    expect(hosted.notes.map((n) => n.message).join("\\n")).toMatch(/real orders/);
    expect(hosted.manualSteps.join("\\n")).toMatch(/connect Public again on Codex/);
    const cli = applyKnownServerProfile(local("uvx", ["publicdotcom-mcp-server"]), "Cursor");
    expect(cli.manualSteps.join("\\n")).toMatch(/set PUBLIC_COM_SECRET on Cursor/);
  });
});
