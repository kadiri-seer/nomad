import { describe, expect, it } from "vitest";
import { MemoryRedis } from "../../apps/web/lib/redis";
import { agenticAccount, robinhoodAccounts, RhNotLinked, seal, unseal, RH_MCP_URL } from "../../apps/web/lib/server/robinhood-account";
import { orderIn, positionsIn, robinhoodTools, usMarket } from "../../apps/web/lib/server/robinhood-tools";
import { rhTradeAction, robinhoodMessage, validRhLimits } from "../../apps/web/lib/robinhood/shared";
import type { AgentRecord } from "../../apps/web/lib/agents/shared";

const SECRET = `0x${"11".repeat(32)}` as const;
const OTHER = `0x${"22".repeat(32)}` as const;
const ACCOUNT = "0x00000000000000000000000000000000000000aa";
// A Tuesday, 11:00 in New York (16:00 UTC in December), and the same day at 20:00 New York time.
const OPEN = Date.UTC(2026, 11, 8, 16, 0);
const CLOSED = Date.UTC(2026, 11, 9, 1, 0);

/** A fake Robinhood: client registration, the token endpoint (single-use renewals) and the Trading MCP. */
function fakeRobinhood() {
  const seen: { url: string; body: string; auth: string | null }[] = [];
  let n = 0;
  let access = "";
  let refresh = "";
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  const failing = new Set<string>();
  const answers: Record<string, unknown> = {
    get_accounts: { accounts: [{ account_number: "5RH001234", agentic_allowed: false }, { account_number: "9AG005678", agentic_allowed: true }] },
    get_portfolio: { total_value: "120.50", buying_power: { amount: "80.25" } },
    get_equity_positions: { results: [{ symbol: "AAPL", quantity: "0.5", average_buy_price: "200" }] },
    get_equity_quotes: { quotes: [{ symbol: "AAPL", last_trade_price: "210.00" }] },
    review_equity_order: { alerts: [] },
    place_equity_order: { order: { id: "0b5c6e2a-1111-2222-3333-444455556666", state: "queued" } },
    cancel_equity_order: { ok: true }
  };
  const tools = [
    { name: "get_accounts", inputSchema: { type: "object" } },
    { name: "get_portfolio", description: "Portfolio.", inputSchema: { type: "object", properties: { account_number: { type: "string" } }, required: ["account_number"] } },
    { name: "get_equity_quotes", description: "Quotes.", inputSchema: { type: "object", properties: { symbols: { type: ["null", "array"], items: { type: "string" } } }, required: ["symbols"] } },
    { name: "place_equity_order", description: "Real money.", inputSchema: { type: "object" } },
    { name: "exercise_option", description: "Not for agents here.", inputSchema: { type: "object" } }
  ];
  const issue = () => {
    n += 1;
    access = `access-token-000${n}`;
    refresh = `refresh-token-000${n}`;
    return { access_token: access, refresh_token: refresh, expires_in: 7 * 86400, token_type: "Bearer" };
  };
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const body = String(init.body ?? "");
    const headers = new Headers(init.headers);
    seen.push({ url, body, auth: headers.get("authorization") });
    if (url.endsWith("/oauth/trading/register")) return Response.json({ client_id: "nomad-client" }, { status: 201 });
    if (url.endsWith("/oauth2/token/")) {
      const f = new URLSearchParams(body);
      if (f.get("grant_type") === "authorization_code") return f.get("code") === "good-code" && f.get("code_verifier") ? Response.json(issue()) : Response.json({ error: "invalid_grant" }, { status: 400 });
      if (f.get("grant_type") === "refresh_token") return f.get("refresh_token") === refresh ? Response.json(issue()) : Response.json({ error: "invalid_grant" }, { status: 401 });
    }
    if (url === RH_MCP_URL) {
      if (headers.get("authorization") !== `Bearer ${access}`) return new Response("", { status: 401 });
      const m = JSON.parse(body) as { id?: number; method: string; params?: { name: string; arguments: Record<string, unknown> } };
      if (m.id === undefined) return new Response("", { status: 202 });
      const result =
        m.method === "initialize"
          ? { protocolVersion: "2025-06-18", capabilities: {} }
          : m.method === "tools/list"
            ? { tools }
            : (calls.push({ name: m.params!.name, args: m.params!.arguments }),
              failing.has(m.params!.name) ? { isError: true, content: [{ type: "text", text: "Insufficient buying power." }] } : { structuredContent: answers[m.params!.name] ?? {}, content: [] });
      return new Response(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: m.id, result })}\n\n`, { headers: { "content-type": "text/event-stream" } });
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;
  return { fetchImpl, seen, calls, answers, failing, expireNow: () => (access = "gone") };
}

async function connected(now = () => OPEN) {
  const rh = fakeRobinhood();
  const redis = new MemoryRedis();
  const accounts = robinhoodAccounts({ redis, secret: SECRET, fetchImpl: rh.fetchImpl, now, sleep: async () => undefined });
  const url = new URL(await accounts.start(ACCOUNT, "https://www.thenomad.website/api/robinhood/callback"));
  await accounts.finish(url.searchParams.get("state")!, "good-code");
  return { rh, redis, accounts };
}

describe("Robinhood sign-in", () => {
  it("keeps the sign-in sealed: only the runner's secret opens it", () => {
    const sealed = seal(SECRET, { access: "access-token-0001" });
    expect(sealed).not.toContain("access-token-0001");
    expect(unseal(SECRET, sealed)).toEqual({ access: "access-token-0001" });
    expect(unseal(OTHER, sealed)).toBeNull();
  });

  it("registers Nomad once, sends people to Robinhood's page with PKCE, and finds their Agentic account", async () => {
    const rh = fakeRobinhood();
    const redis = new MemoryRedis();
    const accounts = robinhoodAccounts({ redis, secret: SECRET, fetchImpl: rh.fetchImpl, now: () => OPEN });
    const redirect = "https://www.thenomad.website/api/robinhood/callback";
    const url = new URL(await accounts.start(ACCOUNT, redirect));
    await accounts.start(ACCOUNT, redirect);
    expect(rh.seen.filter((s) => s.url.endsWith("/register"))).toHaveLength(1);
    expect(JSON.parse(rh.seen[0].body)).toMatchObject({ redirect_uris: [redirect], token_endpoint_auth_method: "none", scope: "internal" });
    expect(url.origin + url.pathname).toBe("https://robinhood.com/oauth");
    expect(url.searchParams.get("client_id")).toBe("nomad-client");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("redirect_uri")).toBe(redirect);

    const done = await accounts.finish(url.searchParams.get("state")!, "good-code");
    expect(done).toEqual({ account: ACCOUNT, agentic: true });
    expect(await accounts.status(ACCOUNT)).toMatchObject({ linked: true, agentic: true, broken: false, last4: "5678" });
    // The tokens are stored sealed, never as they are.
    const stored = String(await redis.cmd(["GET", `nomad:rh:cred:${ACCOUNT}`]));
    expect(stored).not.toContain("access-token-0001");
    expect(stored).not.toContain("refresh-token-0001");
    // A state works once.
    await expect(accounts.finish(url.searchParams.get("state")!, "good-code")).rejects.toThrow(/expired/);
  });

  it("renews before the sign-in lapses, on a refused token, and on the schedule; a refused renewal asks to connect again", async () => {
    let t = OPEN;
    const { rh, accounts } = await connected(() => t);
    expect((await accounts.session(ACCOUNT)).accountNumber).toBe("9AG005678");
    // Robinhood stops taking the token: the session renews once and carries on.
    rh.expireNow();
    const s = await accounts.session(ACCOUNT);
    expect(JSON.parse(await s.call("get_portfolio", { account_number: "9AG005678" }))).toMatchObject({ total_value: "120.50" });
    expect(rh.seen.filter((x) => x.url.endsWith("/oauth2/token/") && x.body.includes("refresh_token=refresh-token-0001"))).toHaveLength(1);
    // Six days on, the schedule renews it before it lapses.
    t += 6 * 86400_000;
    expect(await accounts.keepAlive()).toBe(1);
    // A renewal token that Robinhood refuses (used elsewhere): it is marked, and the person is asked to connect again.
    const redis2 = new MemoryRedis();
    const rh2 = fakeRobinhood();
    const a2 = robinhoodAccounts({ redis: redis2, secret: SECRET, fetchImpl: rh2.fetchImpl, now: () => t });
    const u = new URL(await a2.start(ACCOUNT, "https://x.test/cb"));
    await a2.finish(u.searchParams.get("state")!, "good-code");
    await rh2.fetchImpl("https://api.robinhood.com/oauth2/token/", { method: "POST", body: "grant_type=refresh_token&refresh_token=refresh-token-0001" });
    t += 7 * 86400_000;
    await expect(a2.session(ACCOUNT)).rejects.toBeInstanceOf(RhNotLinked);
    expect(await a2.status(ACCOUNT)).toMatchObject({ linked: true, broken: true });
    await a2.unlink(ACCOUNT);
    expect(await a2.status(ACCOUNT)).toMatchObject({ linked: false });
  });

  it("says whether Robinhood takes Nomad as a client, and remembers a refusal for a while", async () => {
    const { accounts } = await connected();
    expect(await accounts.client("https://www.thenomad.website/api/robinhood/callback")).toEqual({ ok: true, clientId: "nomad-client" });
    let asked = 0;
    const refusing = robinhoodAccounts({ redis: new MemoryRedis(), secret: SECRET, fetchImpl: (async () => (asked++, Response.json({ error: "invalid_redirect_uri" }, { status: 400 }))) as unknown as typeof fetch });
    expect(await refusing.client("https://x.test/cb")).toEqual({ ok: false, error: "Robinhood did not register Nomad (invalid_redirect_uri)." });
    expect(await refusing.client("https://x.test/cb")).toMatchObject({ ok: false });
    expect(asked).toBe(1);
  });

  it("reads the Agentic account from Robinhood's answer, and signs what it should", async () => {
    expect(await agenticAccount({ call: async () => JSON.stringify([{ account_number: "1", agentic_allowed: false }, { account_number: "2", agentic_allowed: true }]) })).toBe("2");
    expect(await agenticAccount({ call: async () => JSON.stringify({ accounts: [{ account_number: "1" }] }) })).toBeNull();
    expect(robinhoodMessage("0xABC", "connect", 5)).toBe("Nomad: connect Robinhood for 0xabc at 5");
    expect(rhTradeAction("5", 2)).toBe("trade my robinhood account with 5 usd an order, 2 orders a day");
    expect(validRhLimits("25.5", 3)).toEqual({ perOrderUsd: "25.5", ordersPerDay: 3 });
    expect(() => validRhLimits("0.5", 1)).toThrow();
    expect(() => validRhLimits("5", 11)).toThrow();
  });
});

describe("Robinhood tools for an agent", () => {
  const agent = { id: "7", owner: ACCOUNT, rhAccount: { perOrderUsd: "10", ordersPerDay: 2 } } as unknown as AgentRecord;
  const cacheOf = () => {
    const m = new Map<string, unknown>();
    return { cacheGet: async <T,>(k: string) => (m.get(k) as T) ?? null, cacheSet: async (k: string, v: unknown) => void m.set(k, v) };
  };
  const tools = async (clock = OPEN) => {
    const { rh, accounts } = await connected();
    const notes: string[] = [];
    const r = await robinhoodTools({ session: await accounts.session(ACCOUNT), agent, cache: cacheOf(), now: clock, day: "2026-12-08", note: async (t) => void notes.push(t), clock: () => clock });
    const run = (name: string, args: Record<string, unknown>) => r.tools.find((t) => t.declaration.name === name)!.run(args);
    return { rh, r, run, notes };
  };

  it("knows New York market hours", () => {
    expect(usMarket(OPEN)).toMatchObject({ open: true });
    expect(usMarket(CLOSED)).toMatchObject({ open: false });
    expect(usMarket(Date.UTC(2026, 11, 12, 16, 0)).open).toBe(false); // a Saturday
  });

  it("offers Robinhood's read-only tools with the account filled in, never its own order tools", async () => {
    const { r, run, rh } = await tools();
    const names = r.tools.map((t) => t.declaration.name);
    expect(names).toEqual(["robinhood_get_portfolio", "robinhood_get_equity_quotes", "robinhood_buy", "robinhood_sell", "robinhood_cancel_order"]);
    expect(JSON.stringify(r.tools[0].declaration)).not.toContain("account_number");
    await run("robinhood_get_portfolio", {});
    expect(rh.calls.at(-1)).toEqual({ name: "get_portfolio", args: { account_number: "9AG005678" } });
    await run("robinhood_get_equity_quotes", { symbols: ["AAPL"] });
    expect(rh.calls.at(-1)).toEqual({ name: "get_equity_quotes", args: { symbols: ["AAPL"] } });
    expect(r.line).toMatch(/ending 5678.*at most \$10 an order, 2 orders a day \(2 left today\).*market is open/);
  });

  it("buys within the creator's limits, after Robinhood's review, once per order", async () => {
    const { run, rh, notes } = await tools();
    expect(await run("robinhood_buy", { symbol: "AAPL", dollars: 50, reason: "x" })).toMatch(/at most \$10 an order/);
    expect(await run("robinhood_buy", { symbol: "not a ticker!", dollars: 5, reason: "x" })).toMatch(/Give a ticker/);
    const out = await run("robinhood_buy", { symbol: "$aapl", dollars: 5, reason: "Earnings beat." });
    expect(out).toMatch(/^Robinhood: placed an order to buy \$5\.00 of AAPL.*queued.*Reason \(its own choice\): Earnings beat\./);
    const [review, place] = rh.calls.slice(-2);
    expect(review).toEqual({ name: "review_equity_order", args: { account_number: "9AG005678", type: "market", time_in_force: "gfd", market_hours: "regular_hours", symbol: "AAPL", side: "buy", dollar_amount: "5.00" } });
    expect(place.name).toBe("place_equity_order");
    expect(place.args.ref_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(notes).toEqual([out]);
    await run("robinhood_sell", { symbol: "AAPL", portion: 0.5, reason: "Take some profit." });
    expect(rh.calls.at(-1)).toMatchObject({ name: "place_equity_order", args: { symbol: "AAPL", side: "sell", quantity: "0.25" } });
    expect(await run("robinhood_buy", { symbol: "MSFT", dollars: 5, reason: "x" })).toMatch(/2 Robinhood orders are used up/);
    expect(await run("robinhood_sell", { symbol: "TSLA", reason: "x" })).toMatch(/used up|holds no TSLA/);
  });

  it("refuses orders while the market is closed, and says what Robinhood's review refused", async () => {
    const closed = await tools(CLOSED);
    expect(await closed.run("robinhood_buy", { symbol: "AAPL", dollars: 5, reason: "x" })).toMatch(/market is closed now/);
    expect(closed.rh.calls.some((c) => c.name === "place_equity_order")).toBe(false);
    const open = await tools();
    open.rh.failing.add("review_equity_order");
    expect(await open.run("robinhood_buy", { symbol: "AAPL", dollars: 5, reason: "x" })).toBe("Not placed: Robinhood's review refused it: Insufficient buying power.");
    expect(open.rh.calls.some((c) => c.name === "place_equity_order")).toBe(false);
    expect(await open.run("robinhood_sell", { symbol: "NVDA", reason: "x" })).toMatch(/holds no NVDA/);
  });

  it("reads positions and orders from Robinhood's answers", () => {
    expect(positionsIn(JSON.stringify({ results: [{ symbol: "aapl", quantity: "1.5" }, { symbol: "X", quantity: "0" }] }))).toEqual([{ symbol: "AAPL", quantity: 1.5 }]);
    expect(orderIn(JSON.stringify({ id: "abc", state: "filled" }))).toEqual({ id: "abc", state: "filled" });
    expect(orderIn("not json")).toEqual({ id: null, state: null });
  });
});
