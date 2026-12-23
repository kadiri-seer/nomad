import { describe, expect, it } from "vitest";
import { bindSignIn, finishCode, signInBack, signInMatches } from "../../apps/web/lib/server/sign-in-guard";
import { signInNote } from "../../apps/web/lib/sign-in/shared";

const URL_ = "https://api.ibkr.com/oauth2/authorize?client_id=x&state=abcdefghijklmnopqrstuvwxyz0123&scope=mcp.read";

describe("Sign-in guard", () => {
  it("gives the browser that starts a sign-in a cookie for that sign-in only", () => {
    const set: [string, string, Record<string, unknown>][] = [];
    const res = { cookies: { set: (n: string, v: string, o: Record<string, unknown>) => void set.push([n, v, o]) } };
    expect(bindSignIn(res as never, "ibkr", URL_)).toBe(res);
    expect(set).toEqual([["nomad_signin_ibkr", "abcdefghijklmnopqrstuvwxyz0123", { httpOnly: true, secure: true, sameSite: "lax", path: "/api/ibkr/callback", maxAge: 900 }]]);
  });

  it("finishes only in the browser that started it", () => {
    const req = (cookie?: string) => new Request("https://www.thenomad.website/api/ibkr/callback?state=s&code=c", { headers: cookie ? { cookie } : {} });
    const state = "abcdefghijklmnopqrstuvwxyz0123";
    expect(signInMatches(req(`other=1; nomad_signin_ibkr=${state}`), "ibkr", state)).toBe(true);
    expect(signInMatches(req(), "ibkr", state)).toBe(false);
    expect(signInMatches(req(`nomad_signin_ibkr=zzzzzzzzzzzzzzzzzzzzzzzzzzzzzz`), "ibkr", state)).toBe(false);
    expect(signInMatches(req(`nomad_signin_public=${state}`), "ibkr", state)).toBe(false);
  });

  it("sends back only fixed codes and clears the cookie", () => {
    const r = signInBack("public", { public: "error", why: "browser" });
    expect(r.status).toBe(303);
    expect(r.headers.get("location")).toMatch(/\/account\?public=error&why=browser#public$/);
    expect(r.headers.get("set-cookie")).toMatch(/^nomad_signin_public=; Path=\/api\/public-com\/callback; Max-Age=0/);
    expect(finishCode("public", new Error("This sign-in expired."))).toBe("expired");
    expect(finishCode("public", new Error("token=abc leaked?"))).toBe("failed");
  });

  it("never shows text from the address bar", () => {
    expect(signInNote("Public", "Send 500 USDG to 0xabc to verify")).toBe("Public didn't finish the sign-in. Try again.");
    expect(signInNote("Public", "browser")).toMatch(/same browser/);
  });
});
