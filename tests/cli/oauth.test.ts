import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { currentKey, readCredential, readSpec, refreshCredential, saveCredential, saveKey } from "@nomad/migration";
import { openapiServe } from "../../apps/cli/src/openapi-serve";
import { setup, type Env } from "../helpers";

let env: Env;
beforeEach(() => {
  env = setup();
});
afterEach(() => env.cleanup());

const SPEC = {
  openapi: "3.0.0",
  info: { title: "Tunes" },
  servers: [{ url: "https://api.tunes.dev" }],
  components: { securitySchemes: { o: { type: "oauth2", flows: { authorizationCode: { authorizationUrl: "https://tunes.dev/auth", tokenUrl: "https://tunes.dev/token", scopes: {} } } } } },
  security: [{ o: [] }],
  paths: { "/me": { get: { operationId: "getMe", summary: "You." } } }
};

/** The API accepts only the token "fresh"; the token address swaps the refresh token for it. */
function tunes(log: string[]) {
  return (async (url: string, init: RequestInit) => {
    if (url === "https://tunes.dev/token") {
      const b = new URLSearchParams(String(init.body));
      log.push(`refresh:${b.get("refresh_token")}:${b.get("client_id")}`);
      return b.get("refresh_token") === "r1" ? new Response(JSON.stringify({ access_token: "fresh", refresh_token: "r2", expires_in: 3600 })) : new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
    }
    const auth = (init.headers as Record<string, string>).Authorization;
    log.push(`call:${auth}`);
    return auth === "Bearer fresh" ? new Response('{"name":"me"}') : new Response('{"error":"expired"}', { status: 401 });
  }) as unknown as typeof fetch;
}

/** Runs Nomad's OpenAPI server in this process and calls one tool on it. */
async function callOnce(keyId: string | undefined, fetchImpl: typeof fetch) {
  const file = join(env.home, "tunes.json");
  writeFileSync(file, JSON.stringify(SPEC));
  const input = new PassThrough();
  const output: string[] = [];
  let ok: () => void = () => undefined;
  const done = new Promise<void>((res) => (ok = res));
  const serving = openapiServe({ spec: file, keyId, fetchImpl, input, write: (t) => (output.push(t), t.includes('"id":2') && ok()) });
  input.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "get_me", arguments: {} } }) + "\n");
  await done;
  input.end();
  await serving;
  return JSON.parse(output.find((l) => l.includes('"id":2'))!).result;
}

describe("OAuth APIs with tokens that run out", () => {
  it("finds the API's token address in its OpenAPI file", () => {
    expect(readSpec(SPEC, "x", "").auth).toMatchObject({ type: "header", token: true, tokenUrl: "https://tunes.dev/token" });
    const sw = readSpec({ swagger: "2.0", info: { title: "Old" }, host: "old.dev", securityDefinitions: { o: { type: "oauth2", flow: "accessCode", tokenUrl: "https://old.dev/token" } }, security: [{ o: [] }], paths: { "/a": { get: {} } } }, "x", "");
    expect(sw.auth).toMatchObject({ token: true, tokenUrl: "https://old.dev/token" });
  });

  it("renews the access token after a 401 and tries the call again once", async () => {
    saveCredential("tunes", { kind: "oauth", access_token: "stale", refresh_token: "r1", token_url: "https://tunes.dev/token", client_id: "app" });
    const log: string[] = [];
    const r = await callOnce("tunes", tunes(log));
    expect(r.isError).toBeUndefined();
    expect(r.content[0].text).toBe('{"name":"me"}');
    expect(log).toEqual(["call:Bearer stale", "refresh:r1:app", "call:Bearer fresh"]);
    const kept = readCredential("tunes") as { access_token: string; refresh_token: string; expires_at: number };
    expect(kept).toMatchObject({ access_token: "fresh", refresh_token: "r2" });
    expect(kept.expires_at).toBeGreaterThan(Date.now());
  });

  it("renews ahead of time when the token has run out, and says plainly when it can't", async () => {
    saveCredential("tunes", { kind: "oauth", access_token: "stale", refresh_token: "r1", token_url: "https://tunes.dev/token", expires_at: Date.now() - 1000 });
    const log: string[] = [];
    expect((await currentKey("tunes", { fetchImpl: tunes(log) })).key).toBe("fresh");
    saveCredential("tunes", { kind: "oauth", access_token: "stale", refresh_token: "bad", token_url: "https://tunes.dev/token" });
    const r = await callOnce("tunes", tunes([]));
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/The API answered 401/);
    expect(r.content[0].text).toMatch(/invalid_grant.*nomad add tunes --key \(no restart needed\)/s);
    await expect(refreshCredential("tunes", { kind: "oauth", access_token: "x" })).rejects.toThrow(/No refresh token/);
  });

  it("uses a new key from the next call, with no restart", async () => {
    saveKey("tunes", "stale");
    const log: string[] = [];
    const f = tunes(log);
    const first = await callOnce("tunes", f);
    expect(first.content[0].text).toMatch(/401[\s\S]*no restart needed/);
    saveKey("tunes", "fresh");
    const second = await callOnce("tunes", f);
    expect(second.content[0].text).toBe('{"name":"me"}');
  });
});
