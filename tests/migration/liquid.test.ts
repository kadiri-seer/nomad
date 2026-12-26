import { describe, expect, it } from "vitest";
import { applyKnownServerProfile, knownServerId } from "@nomad/adapters";
import type { Tool } from "@nomad/schema";

const remote = (url: string): Tool => ({ name: "liquid", kind: "mcp", mcp: { transport: "http", url, args: [], headers: {}, env: {} } }) as unknown as Tool;

describe("Liquid's Co-Invest servers", () => {
  it("recognises both servers and ignores look-alikes", () => {
    for (const u of ["https://coinvest.liquid.trade", "https://coinvest.liquid.trade/mcp", "https://coinvest-computer.liquid.trade/mcp"]) expect(knownServerId(remote(u)), u).toBe("liquid");
    for (const u of ["http://coinvest.liquid.trade/mcp", "https://coinvest.liquid.trade.evil.example/mcp", "https://liquid.trade/mcp", "https://coinvest.liquid.trade:8443/mcp", "https://coinvest.liquid.trade/other"]) expect(knownServerId(remote(u)), u).toBeNull();
  });
  it("says the sign-in stays behind, and which server places orders without a card", () => {
    const computer = applyKnownServerProfile(remote("https://coinvest-computer.liquid.trade/mcp"), "Codex");
    expect(computer.notes.map((n) => n.message).join("\\n")).toMatch(/without a confirmation card/);
    expect(computer.manualSteps.join("\\n")).toMatch(/connect Liquid again on Codex/);
    expect(applyKnownServerProfile(remote("https://coinvest.liquid.trade/mcp"), "Cursor").notes.map((n) => n.message).join("\\n")).toMatch(/confirmed by you/);
  });
});
