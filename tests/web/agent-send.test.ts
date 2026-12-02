import { describe, expect, it } from "vitest";
import { InvalidParamsRpcError, RpcRequestError } from "viem";
import { bundlerMinTip } from "../../apps/web/lib/server/agent-exec";
import { runError } from "../../apps/web/lib/server/runner";

const answer = (body: unknown) => (async () => new Response(JSON.stringify(body))) as unknown as typeof fetch;

describe("sending agent operations", () => {
  it("offers the bundler's minimum tip, plus a tenth", async () => {
    let asked = "";
    const f = (async (_u: string, init: RequestInit) => ((asked = String(init.body)), new Response(JSON.stringify({ result: "0x64" })))) as unknown as typeof fetch;
    expect(await bundlerMinTip("https://bundler.example/key", f)).toBe(110n);
    expect(JSON.parse(asked).method).toBe("rundler_maxPriorityFeePerGas");
    expect(await bundlerMinTip("x", answer({ result: "0x0" }))).toBe(0n);
    expect(await bundlerMinTip("x", answer({ error: { message: "no" } }))).toBe(0n);
    expect(await bundlerMinTip("x", (async () => Promise.reject(new Error("down"))) as unknown as typeof fetch)).toBe(0n);
  });

  it("says why a run stopped, with the service's reason and no addresses", () => {
    const cause = new RpcRequestError({ body: {}, url: "https://rpc.example/v2/secret-key", error: { code: -32602, message: "maxPriorityFeePerGas is 0 but must be at least 1000000" } });
    const e = new InvalidParamsRpcError(cause);
    const line = runError(e);
    expect(line).toMatch(/\(maxPriorityFeePerGas is 0 but must be at least 1000000\)$/);
    expect(line).not.toMatch(/secret-key|https?:/);
    expect(runError(new Error("plain failure at https://x.example/k"))).toBe("plain failure at");
  });
});
