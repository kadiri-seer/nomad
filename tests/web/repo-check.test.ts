import { describe, expect, it } from "vitest";
import { codeReference, repoChecker } from "../../apps/web/lib/server/repo-check";
import { scanText } from "@nomad/security";
import { githubRepo } from "../../apps/web/lib/bounties/shared";

type Files = Record<string, string>;
const COMMIT = "5e876e2d8a1c0f3b4e6a7d9c2b1f0e8d7c6b5a49";
/** A fake GitHub: one repo with these files, public unless said otherwise. */
function github(files: Files, o: { private?: boolean; status?: number } = {}) {
  const calls: string[] = [];
  const f = (async (input: string | URL | Request) => {
    const url = String(input);
    calls.push(url);
    const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
    if (o.status) return new Response("", { status: o.status });
    if (url === "https://api.github.com/repos/me/kit") return json({ private: !!o.private, default_branch: "main" });
    if (url === "https://api.github.com/repos/me/kit/commits/main") return json({ sha: COMMIT });
    if (url === `https://api.github.com/repos/me/kit/git/trees/${COMMIT}?recursive=1`)
      return json({ sha: "abc", tree: Object.entries(files).map(([path, text]) => ({ path, type: "blob", size: text.length })) });
    // Files are read at the commit, never by branch name, which can serve them from before a push.
    const raw = url.replace(`https://raw.githubusercontent.com/me/kit/${COMMIT}/`, "");
    return raw in files ? new Response(files[raw]) : new Response("", { status: 404 });
  }) as typeof fetch;
  return { f, calls };
}
const KEY = `0x${"ab".repeat(32)}`;

describe("repo check", () => {
  it("reads GitHub links and nothing else", () => {
    expect(githubRepo("https://github.com/me/kit")).toEqual({ owner: "me", repo: "kit" });
    expect(githubRepo("https://github.com/me/kit.git/")).toEqual({ owner: "me", repo: "kit" });
    expect(githubRepo("https://gitlab.com/me/kit")).toBeNull();
    expect(githubRepo("https://github.com/me/kit/tree/main")).toBeNull();
  });

  it("passes a public repo with a README and no secrets, and reads each version once", async () => {
    const { f, calls } = github({ "README.md": "# Kit\nRun: node pay.mjs", "pay.mjs": "const key = process.env.AGENT_KEY;", "logo.png": "binary" });
    const store = new Map<string, string>();
    const check = repoChecker({ fetch: f, cache: { get: async (k) => store.get(k) ?? null, set: async (k, v) => void store.set(k, v) } });
    expect(await check("https://github.com/me/kit")).toEqual({ checks: [{ name: "Public GitHub repo", ok: true }, { name: "README", ok: true }, { name: "No secrets committed", ok: true }] });
    expect(calls.some((c) => c.endsWith("logo.png"))).toBe(false);
    const before = calls.length;
    await check("https://github.com/me/kit");
    // Same version: only the repo, its latest commit and its file list are asked again.
    expect(calls.length - before).toBe(3);
  });

  it("names the file and line of a committed key, and asks for a README", async () => {
    const { f } = github({ "src/.env": `RPC=https://rpc\nPRIVATE_KEY=${KEY}\n`, "index.js": "x" });
    const r = await repoChecker({ fetch: f })("https://github.com/me/kit");
    expect(r).toMatchObject({ checks: [{ ok: true }, { name: "README", ok: false }, { name: "No secrets committed", ok: false, detail: /Wallet private key in src\/\.env, line 2/ }] });
    expect(JSON.stringify(r)).not.toContain("abab");
  });

  it("code that refers to a key is not a committed key; a key written into a file still is", async () => {
    const gen = [
      'const payer = Wallet.createRandom();',
      'const data = {',
      '  payer: { address: payer.address, privateKey: payer.privateKey },',
      '  relayer: { address: relayer.address, privateKey: relayer.privateKey },',
      '};',
      'const signer = new Wallet(process.env.PRIVATE_KEY);',
      'const cfg = { privateKey: process.env.PRIVATE_KEY, apiKey: getApiKey() };',
      'api_key = os.environ["API_KEY"]'
    ].join("\n");
    const { f } = github({ "README.md": "# Kit", "gen-keys.mjs": gen, "config.py": 'api_key = os.environ["API_KEY"]\n' });
    expect(await repoChecker({ fetch: f })("https://github.com/me/kit")).toMatchObject({ checks: [{ ok: true }, { ok: true }, { name: "No secrets committed", ok: true }] });
    // Quoted literals in code, and plain values in config files, are still findings.
    // A made-up Stripe-shaped key, put together here so no key-shaped text sits in this file.
    const fake = ["sk", "live", "Zq8Wn3Tr5Yb2Kd7Mx4Pc9Lh6"].join("_");
    const leaks = { "README.md": "# Kit", "a.mjs": `const cfg = { apiKey: "${fake}" };`, ".env.example": `API_KEY=${fake}\n`, "b.mjs": 'const privateKey = "0x4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318";' };
    const r = await repoChecker({ fetch: github(leaks).f })("https://github.com/me/kit");
    expect(JSON.stringify(r)).toMatch(/a\.mjs/);
    expect(JSON.stringify(r)).toMatch(/\.env\.example/);
    expect(JSON.stringify(r)).toMatch(/b\.mjs/);
    // The filter itself: only "Credential assignment" in source files, only unquoted code.
    const line = "  relayer: { privateKey: relayer.privateKey },";
    const hit = scanText(line, "x.mjs")[0];
    expect(codeReference(line, "x.mjs", hit)).toBe(true);
    expect(codeReference(line, "notes.md", hit)).toBe(false);
  });

  it("a private or missing repo fails; GitHub limits or errors say the check could not run", async () => {
    expect(await repoChecker({ fetch: github({}, { private: true }).f })("https://github.com/me/kit")).toMatchObject({ checks: [{ ok: false, detail: /private/ }] });
    expect(await repoChecker({ fetch: github({}, { status: 404 }).f })("https://github.com/me/kit")).toMatchObject({ checks: [{ ok: false, detail: /not found/ }] });
    expect(await repoChecker({ fetch: github({}, { status: 403 }).f })("https://github.com/me/kit")).toEqual({ unavailable: "GitHub is limiting checks right now" });
    expect(await repoChecker({ fetch: github({}).f })("not a link")).toMatchObject({ checks: [{ ok: false, detail: /GitHub repo/ }] });
  });
});
