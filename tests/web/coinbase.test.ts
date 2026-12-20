import { generateKeyPairSync, verify } from "node:crypto";
import { describe, expect, it } from "vitest";
import { MemoryRedis } from "../../apps/web/lib/redis";
import type { AgentRecord } from "../../apps/web/lib/agents/shared";
import { cbTradeAction, coinbaseKeyHash, validCbLimits, type CbLimits } from "../../apps/web/lib/coinbase/shared";
import { cbJwt, CbError, coinbaseApi, parseKey, type CbApi } from "../../apps/web/lib/server/coinbase";
import { coinbaseAccounts } from "../../apps/web/lib/server/coinbase-account";
import { coinbaseTools, refusal, toIncrement, type CbProduct } from "../../apps/web/lib/server/coinbase-tools";

const SECRET = `0x${"ab".repeat(32)}` as const;
const NAME = "organizations/11111111-2222-3333-4444-555555555555/apiKeys/66666666-7777-8888-9999-000000000000";
const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const PEM = pair.privateKey.export({ type: "sec1", format: "pem" }).toString();
// Tuesday Dec 22, 2026, 15:00 UTC = 10:00 New York: the US market is open. 03:00 UTC is closed.
const OPEN = Date.parse("2026-12-22T15:00:00Z");
const CLOSED = Date.parse("2026-12-22T03:00:00Z");

describe("Coinbase keys", () => {
  it("reads Coinbase's key file or the name and private key, and refuses anything but an ECDSA P-256 key", () => {
    expect(parseKey({ file: JSON.stringify({ name: NAME, privateKey: PEM }) })).toEqual({ name: NAME, privateKey: `${PEM.trim()}\n` });
    expect(parseKey({ name: NAME, privateKey: PEM.replace(/\n/g, "\\n") }).name).toBe(NAME);
    const ed = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    expect(() => parseKey({ name: NAME, privateKey: ed })).toThrow(/ECDSA/);
    expect(() => parseKey({ name: "my key", privateKey: PEM })).toThrow(/organizations/);
    expect(() => parseKey({ file: "not json" })).toThrow(/key file/);
  });

  it("signs each request with a fresh ES256 JWT for that method and path, without the query", () => {
    const key = parseKey({ name: NAME, privateKey: PEM });
    const jwt = cbJwt(key, "GET", "/api/v3/brokerage/accounts?limit=250", 1_800_000_000);
    const [h, c, sig] = jwt.split(".");
    const header = JSON.parse(Buffer.from(h, "base64url").toString());
    const claims = JSON.parse(Buffer.from(c, "base64url").toString());
    expect(header).toMatchObject({ alg: "ES256", kid: NAME, typ: "JWT" });
    expect(header.nonce).toMatch(/^[0-9a-f]{32}$/);
    expect(claims).toEqual({ sub: NAME, iss: "cdp", nbf: 1_800_000_000, exp: 1_800_000_120, uri: "GET api.coinbase.com/api/v3/brokerage/accounts" });
    expect(verify("sha256", Buffer.from(`${h}.${c}`), { key: pair.publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(sig, "base64url"))).toBe(true);
    expect(cbJwt(key, "GET", "/x", 1).split(".")[0]).not.toBe(cbJwt(key, "GET", "/x", 1).split(".")[0]);
  });

  it("fingerprints the pasted key the same way every time, for the signature", async () => {
    expect(await coinbaseKeyHash({ name: NAME, privateKey: PEM })).toBe(await coinbaseKeyHash({ name: NAME, privateKey: PEM }));
    expect(await coinbaseKeyHash({ name: NAME, privateKey: PEM })).not.toBe(await coinbaseKeyHash({ file: "{}" }));
  });
});

describe("Coinbase connection", () => {
  const perms = (p: Record<string, unknown>, status = 200) =>
    (async (url: string) => {
      expect(url).toBe("https://api.coinbase.com/api/v3/brokerage/key_permissions");
      return Response.json(p, { status });
    }) as typeof fetch;
  const key = () => parseKey({ name: NAME, privateKey: PEM });

  it("keeps only a key that can view and trade but not transfer, encrypted", async () => {
    const redis = new MemoryRedis();
    const ok = coinbaseAccounts({ redis, secret: SECRET, fetchImpl: perms({ can_view: true, can_trade: true, can_transfer: false, portfolio_uuid: "p-1", portfolio_type: "CONSUMER" }) });
    expect(await ok.connect("0xAbC", key())).toMatchObject({ linked: true, portfolioType: "CONSUMER" });
    const raw = String(await redis.cmd(["GET", "nomad:cb:cred:0xabc"]));
    expect(raw).not.toContain("PRIVATE KEY");
    expect(raw).not.toContain("apiKeys");
    expect(await ok.status("0xabc")).toMatchObject({ linked: true, broken: false });
    for (const p of [{ can_view: true, can_trade: true, can_transfer: true }, { can_view: true, can_trade: false, can_transfer: false }]) {
      const r = new MemoryRedis();
      await expect(coinbaseAccounts({ redis: r, secret: SECRET, fetchImpl: perms(p) }).connect("0x1", key())).rejects.toThrow(/Transfer|can't trade/);
      expect(await r.cmd(["GET", "nomad:cb:cred:0x1"])).toBeNull();
    }
    await expect(coinbaseAccounts({ redis: new MemoryRedis(), secret: SECRET, fetchImpl: perms({}, 401) }).connect("0x1", key())).rejects.toThrow(/didn't accept that key/);
  });

  it("marks the key broken when Coinbase refuses it later, and forgets it on disconnect", async () => {
    const redis = new MemoryRedis();
    let refuse = false;
    const f = (async (url: string) => (url.endsWith("key_permissions") ? Response.json({ can_view: true, can_trade: true }) : refuse ? new Response("no", { status: 401 }) : Response.json({ accounts: [] }))) as typeof fetch;
    const cb = coinbaseAccounts({ redis, secret: SECRET, fetchImpl: f });
    await cb.connect("0xa", key());
    await (await cb.api("0xa")).get("/api/v3/brokerage/accounts");
    refuse = true;
    await expect((await cb.api("0xa")).get("/api/v3/brokerage/accounts")).rejects.toBeInstanceOf(CbError);
    expect(await cb.status("0xa")).toMatchObject({ broken: true });
    await expect(cb.api("0xa")).rejects.toThrow(/refused the key/);
    await cb.unlink("0xa");
    expect(await cb.status("0xa")).toMatchObject({ linked: false });
    expect(await redis.cmd(["SCARD", "nomad:cb:linked"])).toBe(0);
  });

  it("sends a signed request to Coinbase", async () => {
    let auth = "";
    const api = coinbaseApi(key(), { fetch: (async (_u: string, init: RequestInit) => ((auth = new Headers(init.headers).get("authorization") ?? ""), Response.json({ ok: 1 }))) as typeof fetch });
    expect(await api.get("/api/v3/brokerage/accounts", { limit: 1 })).toEqual({ ok: 1 });
    expect(auth).toMatch(/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
  });
});

describe("Coinbase limits", () => {
  it("takes dollars per order, orders a day and crypto, stocks or both", () => {
    expect(validCbLimits("25", 3, ["stocks", "crypto", "futures"])).toEqual({ perOrderUsd: "25", ordersPerDay: 3, markets: ["crypto", "stocks"] });
    expect(() => validCbLimits("0.5", 3, ["crypto"])).toThrow(/\$1 to \$500/);
    expect(() => validCbLimits("5", 11, ["crypto"])).toThrow(/1 to 10/);
    expect(() => validCbLimits("5", 1, [])).toThrow(/crypto, stocks/);
    expect(cbTradeAction({ perOrderUsd: "5", ordersPerDay: 2, markets: ["stocks", "crypto"] })).toBe("trade my coinbase portfolio with 5 usd an order, 2 orders a day, crypto and stocks");
  });
});

const BTC: CbProduct = { product_id: "BTC-USD", product_type: "SPOT", price: "100000", quote_currency_id: "USD", base_currency_id: "BTC", base_increment: "0.00000001", quote_increment: "0.01", quote_min_size: "1", base_min_size: "0.00000001" };
const AAPL: CbProduct = { product_id: "AAPL-USD", product_type: "EQUITY", price: "250", quote_currency_id: "USD", base_currency_id: "AAPL", base_increment: "0.000001", quote_increment: "0.01", quote_min_size: "1", equity_product_details: { ticker: "AAPL", fractionable: true } };
const PERP: CbProduct = { product_id: "BTC-PERP-INTX", product_type: "FUTURE", quote_currency_id: "USDC" };

describe("what an agent may trade on Coinbase", () => {
  it("allows crypto and US stocks against USD or USDC, never futures, and stocks only while the market is open", () => {
    expect(refusal(BTC, ["crypto"], "BUY", CLOSED)).toBeNull();
    expect(refusal(AAPL, ["crypto", "stocks"], "BUY", OPEN)).toBeNull();
    expect(refusal(AAPL, ["crypto", "stocks"], "BUY", CLOSED)).toMatch(/closed/);
    expect(refusal(AAPL, ["crypto"], "BUY", OPEN)).toMatch(/didn't allow stocks/);
    expect(refusal(PERP, ["crypto", "stocks"], "BUY", OPEN)).toMatch(/no futures/);
    expect(refusal({ ...BTC, product_id: "ETH-BTC", quote_currency_id: "BTC" }, ["crypto"], "BUY", OPEN)).toMatch(/USD or USDC/);
    expect(refusal({ ...BTC, cancel_only: true }, ["crypto"], "BUY", OPEN)).toMatch(/isn't taking orders/);
    expect(refusal({ ...AAPL, equity_product_details: { liquidate_only: true } }, ["stocks"], "BUY", OPEN)).toMatch(/only selling/);
    expect(toIncrement(0.123456789, "0.00000001")).toBe("0.12345678");
    expect(toIncrement(12.349, "0.01")).toBe("12.34");
  });
});

describe("an agent's Coinbase tools", () => {
  const agent = (cb: CbLimits): AgentRecord => ({ id: "7", name: "Scout", template: "blank", owner: "0x1", cbAccount: cb }) as unknown as AgentRecord;
  function harness(o: { cb?: CbLimits; previewErrs?: string[]; holding?: string; now?: number } = {}) {
    const posts: { path: string; body: any }[] = [];
    const cache = new Map<string, unknown>();
    const notes: string[] = [];
    const api: CbApi = {
      get: async (path): Promise<any> => {
        if (path === "/api/v3/brokerage/products/BTC-USD") return BTC;
        if (path === "/api/v3/brokerage/products/AAPL-USD") return AAPL;
        if (path === "/api/v3/brokerage/products/BTC-PERP-INTX") return PERP;
        if (path === "/api/v3/brokerage/key_permissions") return { portfolio_uuid: "pf-1" };
        if (path === "/api/v3/brokerage/portfolios/pf-1") return { breakdown: { equity_positions: [{ available_to_trade_equity: { value: "0.4", currency: "AAPL" }, total_balance_equity: { value: "0.4", currency: "AAPL" }, total_balance_fiat: { value: "100", currency: "USD" } }] } };
        if (path === "/api/v3/brokerage/accounts") return { accounts: [{ currency: "USD", available_balance: { value: "40" } }, { currency: "BTC", available_balance: { value: o.holding ?? "0.000123456789" } }] };
        throw new Error(`unexpected ${path}`);
      },
      post: async (path, body): Promise<any> => {
        posts.push({ path, body });
        if (path.endsWith("/preview")) return { preview_id: "pv-1", errs: o.previewErrs ?? [], order_total: "5.03", commission_total: "0.03", est_average_filled_price: "100000" };
        return { success: true, success_response: { order_id: "ord-1" } };
      }
    };
    const now = o.now ?? OPEN;
    const make = () =>
      coinbaseTools({
        api,
        agent: agent(o.cb ?? { perOrderUsd: "10", ordersPerDay: 2, markets: ["crypto", "stocks"] }),
        cache: { cacheGet: async (k) => (cache.get(k) as never) ?? null, cacheSet: async (k, v) => void cache.set(k, v) },
        now,
        day: "2026-12-22",
        note: async (t) => void notes.push(t),
        clock: () => now
      });
    const tool = async (name: string, args: Record<string, unknown>) => (await make()).tools.find((t) => t.declaration.name === name)!.run(args);
    return { posts, notes, tool, make };
  }

  it("previews, then places a market buy in dollars with a fresh order id, and writes it to the moves", async () => {
    const h = harness();
    const out = await h.tool("coinbase_buy", { product_id: "btc-usd", dollars: 5, reason: "trend" });
    expect(out).toMatch(/placed an order to buy \$5\.00 of BTC-USD.*Order ord-1/);
    expect(h.posts.map((p) => p.path)).toEqual(["/api/v3/brokerage/orders/preview", "/api/v3/brokerage/orders"]);
    expect(h.posts[1].body).toMatchObject({ product_id: "BTC-USD", side: "BUY", order_configuration: { market_market_ioc: { quote_size: "5.00" } }, preview_id: "pv-1" });
    expect(h.posts[1].body.client_order_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(h.posts[1].body.equity_order_metadata).toBeUndefined();
    expect(h.notes[0]).toMatch(/Reason \(its own choice\): trend/);
  });

  it("marks stock orders as regular-hours market orders", async () => {
    const h = harness();
    await h.tool("coinbase_buy", { product_id: "AAPL-USD", dollars: 5, reason: "earnings" });
    expect(h.posts[1].body.equity_order_metadata).toEqual({ equity_trading_session: "EQUITY_TRADING_SESSION_NORMAL", displayed_order_config: "MARKET_GFD" });
  });

  it("refuses over the limit, futures, closed markets, a preview problem, and orders past the day's count", async () => {
    expect(await harness().tool("coinbase_buy", { product_id: "BTC-USD", dollars: 50, reason: "x" })).toMatch(/at most \$10/);
    expect(await harness().tool("coinbase_buy", { product_id: "BTC-PERP-INTX", dollars: 5, reason: "x" })).toMatch(/no futures/);
    expect(await harness({ now: CLOSED }).tool("coinbase_buy", { product_id: "AAPL-USD", dollars: 5, reason: "x" })).toMatch(/closed/);
    const bad = harness({ previewErrs: ["INSUFFICIENT_FUND"] });
    expect(await bad.tool("coinbase_buy", { product_id: "BTC-USD", dollars: 5, reason: "x" })).toMatch(/preview refused it \(INSUFFICIENT_FUND\)/);
    expect(bad.posts.map((p) => p.path)).toEqual(["/api/v3/brokerage/orders/preview"]);
    const day = harness({ cb: { perOrderUsd: "10", ordersPerDay: 1, markets: ["crypto"] } });
    await day.tool("coinbase_buy", { product_id: "BTC-USD", dollars: 5, reason: "x" });
    expect(await day.tool("coinbase_buy", { product_id: "BTC-USD", dollars: 5, reason: "x" })).toMatch(/1 Coinbase orders are used up/);
  });

  it("sells part of a holding, rounded down to the product's increment", async () => {
    const h = harness();
    const out = await h.tool("coinbase_sell", { product_id: "BTC-USD", portion: 0.5, reason: "take profit" });
    expect(h.posts[1].body).toMatchObject({ side: "SELL", order_configuration: { market_market_ioc: { base_size: "0.00006172" } } });
    expect(out).toMatch(/sell 0\.00006172 BTC \(50%\)/);
    expect(await harness({ holding: "0" }).tool("coinbase_sell", { product_id: "BTC-USD", reason: "x" })).toMatch(/holds no BTC/);
  });

  it("finds stock holdings in the portfolio breakdown, to show and to sell", async () => {
    const h = harness();
    expect(JSON.parse(await h.tool("coinbase_balances", {}))).toMatchObject({ balances: [{ currency: "USD", available: 40 }, { currency: "BTC" }], stocks: [{ symbol: "AAPL", shares: 0.4, valueUsd: 100 }] });
    await h.tool("coinbase_sell", { product_id: "AAPL-USD", reason: "trim" });
    expect(h.posts[1].body).toMatchObject({ side: "SELL", order_configuration: { market_market_ioc: { base_size: "0.400000" } }, equity_order_metadata: { displayed_order_config: "MARKET_GFD" } });
  });

  it("tells the agent its limits and what it may trade", async () => {
    const { line, tools } = await harness({ cb: { perOrderUsd: "10", ordersPerDay: 2, markets: ["crypto"] } }).make();
    expect(line).toMatch(/trade crypto there.*at most \$10 an order, 2 orders a day \(2 left today\).*No futures/);
    expect(tools.map((t) => t.declaration.name)).toEqual(["coinbase_balances", "coinbase_find", "coinbase_product", "coinbase_price_history", "coinbase_recent_fills", "coinbase_buy", "coinbase_sell"]);
  });
});
