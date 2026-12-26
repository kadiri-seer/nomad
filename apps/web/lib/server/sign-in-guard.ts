/**
 * Ties each broker or exchange sign-in to the browser that started it.
 *
 * Without this, someone could start connecting their own Nomad account, send the sign-in link to another person, and
 * have that person's brokerage linked to the sender's Nomad account when they log in (a login mix-up attack). So when a
 * person starts connecting, their browser gets a cookie holding the sign-in's one-use state; the callback finishes only
 * when the state in the address matches that cookie, then clears it.
 */
import { timingSafeEqual } from "node:crypto";
import type { NextResponse } from "next/server";
import type { SignInCode } from "../sign-in/shared";
import { WEBSITE } from "../site";

export type SignInService = "robinhood" | "raeto" | "binance" | "ibkr" | "public" | "liquid";
const PATHS: Record<SignInService, string> = {
  robinhood: "/api/robinhood/callback",
  raeto: "/api/raeto/callback",
  binance: "/api/binance/callback",
  ibkr: "/api/ibkr/callback",
  public: "/api/public-com/callback",
  liquid: "/api/liquid/callback"
};
const cookieName = (s: SignInService) => `nomad_signin_${s}`;
const MAX_AGE_S = 15 * 60;

/** Gives the browser the cookie for the sign-in link in `url`, on the response that returns the link. */
export function bindSignIn<T extends NextResponse>(res: T, service: SignInService, url: string): T {
  const state = new URL(url).searchParams.get("state");
  if (state) res.cookies.set(cookieName(service), state, { httpOnly: true, secure: true, sameSite: "lax", path: PATHS[service], maxAge: MAX_AGE_S });
  return res;
}

/** Whether this browser started the sign-in with this state. */
export function signInMatches(req: Request, service: SignInService, state: string): boolean {
  const want = cookieName(service);
  const raw = (req.headers.get("cookie") ?? "")
    .split(";")
    .map((c) => c.trim())
    .find((c) => c.startsWith(`${want}=`));
  const got = raw ? decodeURIComponent(raw.slice(want.length + 1)) : "";
  if (!got || got.length !== state.length) return false;
  return timingSafeEqual(Buffer.from(got), Buffer.from(state));
}

/** Back to the account page with how it went (a fixed code), clearing the sign-in cookie. */
export function signInBack(service: SignInService, params: Record<string, string>, hash: string = service): Response {
  const u = new URL("/account", process.env.NOMAD_SITE_URL?.trim() || WEBSITE);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  u.hash = hash;
  return new Response(null, { status: 303, headers: { location: u.toString(), "set-cookie": `${cookieName(service)}=; Path=${PATHS[service]}; Max-Age=0; HttpOnly; Secure; SameSite=Lax`, "cache-control": "no-store" } });
}

/** The code for a failed finish: an expired state, or anything else. The detail stays in the server's log. */
export function finishCode(service: SignInService, e: unknown): SignInCode {
  const m = String((e as Error)?.message ?? e);
  console.error(`sign-in ${service}`, m.slice(0, 200));
  return /expired/i.test(m) ? "expired" : "failed";
}
