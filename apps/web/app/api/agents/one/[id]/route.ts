/**
 * One agent: what anyone may see of it (GET), and its creator's own requests (POST, signed by the creator's Google
 * wallet, which owns the agent's wallet): see its moves, reports and holdings; pause, resume or set how often it runs;
 * read or change its instructions; let it pay Stoa services from its own wallet (a new grant that adds signing).
 */
import { HIDE_FROM_LIVE_ACTION, SHOW_ON_LIVE_ACTION } from "@/lib/live/shared";
import { liveIndex } from "@/lib/server/live";
import { terminalLinks } from "@/lib/server/terminal";
import { listingStore } from "@/lib/server/listings";
import { agentReady } from "@/lib/server/directory-tools";
import { directoryApi } from "@/lib/directory";
import { PB_MARKET_NAMES, PB_STOP_ACTION, pbTradeAction, validPbLimits, type PbLimits } from "@/lib/public-com/shared";
import { LQ_STOP_ACTION, lqTradeAction, validLqLimits, type LqLimits } from "@/lib/liquid/shared";
import { liquidAccounts } from "@/lib/server/liquid-account";
import { publicAccounts } from "@/lib/server/public-account";
import { IB_STOP_ACTION, ibTradeAction, validIbLimits, type IbLimits } from "@/lib/ibkr/shared";
import { ibkrAccounts } from "@/lib/server/ibkr-account";
import { BN_STOP_ACTION, bnTradeAction, validBnLimits, type BnLimits } from "@/lib/binance/shared";
import { binanceAccounts } from "@/lib/server/binance-account";
import { CB_STOP_ACTION, cbTradeAction, validCbLimits, type CbLimits } from "@/lib/coinbase/shared";
import { coinbaseAccounts } from "@/lib/server/coinbase-account";
import { keccak256, toHex, verifyMessage, type Hex } from "viem";
import { veninCheck } from "@/lib/server/venin-check";
import { json, rateLimited } from "@/lib/server/account-routes";
import { AgentApiError, agentEnv, applyPayGrant, ownerAgent, publicAgent } from "@/lib/server/agent-api";
import { HL_MAX_PER_TRADE, HL_MIN_PER_TRADE, hiresAction, limitsAction, validLimits, type AgentLimits, ownerActionMessage, payGrantAction, ponsGrantAction, longbowGrantAction, passportGrantAction, PASSPORT_ACTION, tokyoGrantAction, IDLE_CASH_OFF, IDLE_CASH_PCTS, idleCashAction, RUN_EVERY_HOURS_CUSTOM, runEveryOptions, everyText, validHires, venueAction, MAX_AGENT_LISTINGS, type HireLimits } from "@/lib/agents/shared";
import { hlApi, hlLinkStatus } from "@/lib/server/hyperliquid";
import { PM_MAX_TRADE_USD, PM_MIN_TRADE_USD, pmLinkKey } from "@/lib/server/polymarket";
import { robinhoodAccounts } from "@/lib/server/robinhood-account";
import { RH_STOP_ACTION, rhTradeAction, validRhLimits } from "@/lib/robinhood/shared";
import { BORROW_CAPS, BORROW_OFF, borrowAction } from "@/lib/longbow/shared";
import { grantUsesLongbow, grantUsesPons, grantUsesRegistry, grantUsesTokyo } from "@/lib/agents/wallet";
import { PONS_ON_ACTION, PONS_STOP_ACTION } from "@/lib/pons/shared";
import { ponsFor, ponsOn } from "@/lib/server/pons-env";
import { tokyoAction } from "@/lib/tokyo/shared";
import { isRaetoModel, raetoAiAction } from "@/lib/raeto/shared";
import { raetoAccounts } from "@/lib/server/raeto-account";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

export async function GET(_req: Request, ctx: Ctx) {
  const { id } = await ctx.params;
  const env = agentEnv();
  if (!env || !/^\d{1,30}$/.test(id)) return json({ error: "Not found." }, 404);
  const a = await env.store.get(id);
  if (!a) return json({ error: "Not found." }, 404);
  return json({ agent: publicAgent(a) });
}

export async function POST(req: Request, ctx: Ctx) {
  if (await rateLimited(req, "agent-owner", 30)) return json({ error: "Too many requests. Wait a minute." }, 429);
  const { id } = await ctx.params;
  const env = agentEnv();
  if (!env || !/^\d{1,30}$/.test(id)) return json({ error: "Not found." }, 404);
  const a = await env.store.get(id);
  if (!a) return json({ error: "Not found." }, 404);
  let b: {
    action?: string;
    at?: number;
    signature?: string;
    runEveryHours?: number;
    instructions?: string;
    hires?: { perDay?: unknown; maxUsd?: unknown } | null;
    deferredAction?: unknown;
    venue?: unknown;
    amount?: unknown;
    maxLeverage?: unknown;
    limits?: unknown;
    sessionEntityId?: unknown;
    sessionDeadline?: unknown;
    on?: unknown;
    pct?: unknown;
    perOrderUsd?: unknown;
    markets?: unknown;
    mode?: unknown;
    options?: unknown;
    ordersPerDay?: unknown;
    maxUsd?: unknown;
    model?: unknown;
    listings?: unknown;
  };
  try {
    b = await req.json();
  } catch {
    return json({ error: "Not JSON." }, 400);
  }
  const text = typeof b.instructions === "string" ? b.instructions.replace(/\r\n/g, "\n").trim() : "";
  // Read-only tools from listed projects (lib/server/listings.ts) that its runs may use: up to 3, each listed and
  // offering tools hosted agents can use.
  let listed: string[] | null = null;
  if (b.action === "listings") {
    const ids = Array.isArray(b.listings) ? [...new Set((b.listings as unknown[]).map(String))] : [];
    if (ids.length > MAX_AGENT_LISTINGS) return json({ error: `Choose up to ${MAX_AGENT_LISTINGS} projects.` }, 400);
    if (a.template === "trader") return json({ error: "A Trader uses Nomad's own checks only." }, 400);
    const found = await Promise.all(ids.map((x) => listingStore(env.redis).get(x).catch(() => null)));
    // Not listed by a project: a keyless public API from the directory (checked when a run first uses it).
    const bad = ids.filter((x, i) => (!found[i] || found[i]!.status !== "listed" || !found[i]!.agentTools?.length) && !agentReady(directoryApi(x)));
    if (bad.length) return json({ error: `${bad.join(", ")} can't be used by hosted agents: it isn't listed, its check is failing, or it has no keyless read-only tools (public APIs must need no key and have at most 60 operations).` }, 400);
    listed = ids.sort();
  }
  let hires: HireLimits | null = null;
  if (b.action === "hires") {
    try {
      hires = validHires(b.hires);
    } catch (e) {
      return json({ error: (e as Error).message }, 400);
    }
  }
  // Trading its creator's Robinhood brokerage account: the limits are part of what they sign.
  let rh: { perOrderUsd: string; ordersPerDay: number } | null = null;
  if (b.action === "robinhood" && b.on === true) {
    try {
      rh = validRhLimits(b.perOrderUsd, b.ordersPerDay);
    } catch (e) {
      return json({ error: (e as Error).message }, 400);
    }
  }
  // Trading its creator's Coinbase portfolio: the limits and markets are part of what they sign.
  let cb: CbLimits | null = null;
  if (b.action === "coinbase" && b.on === true) {
    try {
      cb = validCbLimits(b.perOrderUsd, b.ordersPerDay, b.markets);
    } catch (e) {
      return json({ error: (e as Error).message }, 400);
    }
  }
  // Trading its creator's Public.com account: the limits and markets are part of what they sign.
  let pb: PbLimits | null = null;
  if (b.action === "public" && b.on === true) {
    try {
      pb = validPbLimits(b.perOrderUsd, b.ordersPerDay, b.markets);
    } catch (e) {
      return json({ error: (e as Error).message }, 400);
    }
  }
  // Trading its creator's Liquid account: the limits are part of what they sign.
  let lq: LqLimits | null = null;
  if (b.action === "liquid" && b.on === true) {
    try {
      lq = validLqLimits(b.perOrderUsd, b.ordersPerDay, b.maxLeverage);
    } catch (e) {
      return json({ error: (e as Error).message }, 400);
    }
  }
  // Working in its creator's Interactive Brokers account: the mode and limits are part of what they sign.
  let ib: IbLimits | null = null;
  if (b.action === "ibkr" && b.on === true) {
    try {
      ib = validIbLimits(b.mode, b.perOrderUsd, b.ordersPerDay, b.options);
    } catch (e) {
      return json({ error: (e as Error).message }, 400);
    }
  }
  // Trading its creator's Binance Agentic sub-account: the limits are part of what they sign.
  let bn: BnLimits | null = null;
  if (b.action === "binance" && b.on === true) {
    try {
      bn = validBnLimits(b.perOrderUsd, b.ordersPerDay);
    } catch (e) {
      return json({ error: (e as Error).message }, 400);
    }
  }
  let limits: AgentLimits | null = null;
  if (b.action === "limits") {
    try {
      limits = validLimits((b.limits ?? {}) as Partial<AgentLimits>);
    } catch (e) {
      return json({ error: (e as Error).message }, 400);
    }
  }
  const idlePct = b.action === "idlecash" && b.on === true && (IDLE_CASH_PCTS as readonly number[]).includes(Number(b.pct)) ? Number(b.pct) : null;
  if (b.action === "idlecash" && b.on === true && idlePct === null) return json({ error: `Pick ${IDLE_CASH_PCTS.join(", ")} percent.` }, 400);
  const borrowCap = b.action === "borrow" && b.on === true && (BORROW_CAPS as readonly number[]).includes(Number(b.maxUsd)) ? Number(b.maxUsd) : null;
  if (b.action === "borrow" && b.on === true && borrowCap === null) return json({ error: `Pick ${BORROW_CAPS.join(", ")} USDG.` }, 400);
  const action =
    b.action === "pons" && b.on === true
      ? PONS_ON_ACTION
      : b.action === "pons" && b.on === false
      ? PONS_STOP_ACTION
      : b.action === "pons-grant" && typeof b.deferredAction === "string"
      ? ponsGrantAction(b.deferredAction)
      : b.action === "live" && typeof b.on === "boolean"
      ? b.on
        ? SHOW_ON_LIVE_ACTION
        : HIDE_FROM_LIVE_ACTION
      : borrowCap !== null
      ? borrowAction(borrowCap)
      : b.action === "borrow" && b.on === false
      ? BORROW_OFF
      : idlePct !== null
      ? idleCashAction(idlePct)
      : b.action === "idlecash" && b.on === false
      ? IDLE_CASH_OFF
      : lq
      ? lqTradeAction(lq)
      : b.action === "liquid" && b.on === false
      ? LQ_STOP_ACTION
      : pb
      ? pbTradeAction(pb)
      : b.action === "public" && b.on === false
      ? PB_STOP_ACTION
      : ib
      ? ibTradeAction(ib)
      : b.action === "ibkr" && b.on === false
      ? IB_STOP_ACTION
      : bn
      ? bnTradeAction(bn)
      : b.action === "binance" && b.on === false
      ? BN_STOP_ACTION
      : cb
      ? cbTradeAction(cb)
      : b.action === "coinbase" && b.on === false
      ? CB_STOP_ACTION
      : rh
      ? rhTradeAction(rh.perOrderUsd, rh.ordersPerDay)
      : b.action === "robinhood" && b.on === false
      ? RH_STOP_ACTION
      : limits
      ? limitsAction(limits)
      : b.action === "unlink-terminal"
      ? "unlink terminal"
      : b.action === "pause" || b.action === "resume"
      ? b.action
      : b.action === "schedule" && (RUN_EVERY_HOURS_CUSTOM as readonly number[]).includes(Number(b.runEveryHours))
        ? `run every ${Number(b.runEveryHours)} hours`
        : b.action === "read"
          ? "read instructions"
          : b.action === "view"
            ? "view"
          : b.action === "instructions"
            ? `set instructions ${keccak256(toHex(text))}`
            : b.action === "listings"
              ? `listings ${(listed ?? []).join(",") || "none"}`
              : b.action === "hires"
              ? hiresAction(hires)
              : b.action === "pay-grant" && typeof b.deferredAction === "string"
                ? payGrantAction(b.deferredAction)
                : b.action === "longbow-grant" && typeof b.deferredAction === "string"
                ? longbowGrantAction(b.deferredAction)
                : b.action === "passport-grant" && typeof b.deferredAction === "string"
                ? passportGrantAction(b.deferredAction)
                : b.action === "tokyo-grant" && typeof b.deferredAction === "string"
                ? tokyoGrantAction(b.deferredAction)
                : b.action === "tokyo"
                ? tokyoAction(b.on === true)
                : b.action === "raeto"
                ? raetoAiAction(isRaetoModel(b.model) ? b.model : null)
                : b.action === "passport"
                ? PASSPORT_ACTION
                : b.action === "venue" && b.venue === "robinhood"
                  ? venueAction("robinhood")
                  : b.action === "venue" && (b.venue === "hyperliquid" || b.venue === "polymarket") && typeof b.amount === "string" && /^\d{1,3}(\.\d{1,2})?$/.test(b.amount)
                    ? venueAction(b.venue, b.amount)
                    : null;
  if (!action) return json({ error: "Unknown change." }, 400);
  const at = Number(b.at);
  if (!Number.isFinite(at) || Math.abs(Date.now() - at) > 10 * 60_000) return json({ error: "The signature is too old. Try again." }, 400);
  const ok = typeof b.signature === "string" && (await verifyMessage({ address: a.signer, message: ownerActionMessage(id, action, at), signature: b.signature as Hex }).catch(() => false));
  if (!ok) return json({ error: "Only the agent's creator can change it." }, 403);
  // A change is made once per signature: one seen in transit cannot be sent again to undo or repeat it.
  if (b.action !== "read" && b.action !== "view" && !(await env.store.lock(`owner-sig:${keccak256(b.signature as Hex)}`, 15 * 60))) return json({ error: "That signature was used already. Try again." }, 409);
  // Its instructions are private: only its creator reads or changes them. A Trader follows Nomad's rules instead.
  if (b.action === "read") return json({ instructions: a.instructions ?? "", strategy: (await env.store.cacheGet<string>(`strategy:${id}`).catch(() => null)) ?? "" });
  if (b.action === "view") return json({ agent: ownerAgent(a), moves: await env.store.moves(id, 30), positions: await env.store.positions(id) });
  if (b.action === "raeto") {
    const model = isRaetoModel(b.model) ? b.model : null;
    if (b.model !== null && b.model !== undefined && !model) return json({ error: "Pick one of the models listed." }, 400);
    if (model) {
      const s = await raetoAccounts({ redis: env.redis, secret: env.secret }).status(a.owner);
      if (!s.linked || s.broken) return json({ error: "Connect Raeto on your account page first." }, 400);
      a.raeto = { model };
      await env.store.save(a);
      await env.store.addMove(id, { at: Date.now(), text: `Its creator set its AI to run through Raeto on ${model}, paid from their Raeto credits within the limit they set there.` });
    } else {
      delete a.raeto;
      await env.store.save(a);
      await env.store.addMove(id, { at: Date.now(), text: "Its creator set its AI back to Nomad's, charged to their credits." });
    }
    return json({ agent: ownerAgent(a) });
  }
  if (b.action === "tokyo") {
    if (b.on === true) {
      if (!a.sessionSigns || !grantUsesTokyo(a.deferredAction)) return json({ error: "Its wallet key cannot work Tokyo's job board yet. Try again: your page asks for that permission first." }, 400);
      a.tokyoOn = true;
      await env.store.save(a);
      await env.store.addMove(id, { at: Date.now(), text: "Its creator let it take Tokyo Futuro city jobs, as part of the Nomad crew. It takes a written job when it has room, at the end of its runs: gas and its AI come from your credits, and a job's bond from its $ZENI." });
      if (a.status === "active") await env.store.schedule(id, Date.now());
    } else {
      delete a.tokyoOn;
      await env.store.save(a);
      await env.store.addMove(id, { at: Date.now(), text: "Its creator turned Tokyo Futuro city jobs off. Jobs it already took stay on the board until they settle." });
    }
    return json({ agent: ownerAgent(a) });
  }
  if (b.action === "passport") {
    if (a.passport) return json({ agent: ownerAgent(a) });
    if (!grantUsesRegistry(a.deferredAction)) return json({ error: "Its wallet key cannot register it yet. Try again: your page asks for that permission first." }, 400);
    delete a.passportTries;
    await env.store.save(a);
    await env.store.queuePassport(id, true);
    await env.store.addMove(id, { at: Date.now(), text: "Its creator asked for its on-chain identity. Nomad registers it within 15 minutes." });
    return json({ agent: ownerAgent(a) });
  }
  if (b.action === "pay-grant" || b.action === "longbow-grant" || b.action === "passport-grant" || b.action === "tokyo-grant" || b.action === "pons-grant") {
    try {
      const next = applyPayGrant(a, b);
      if (b.action === "pons-grant" && !grantUsesPons(next.deferredAction)) return json({ error: "That grant does not include Pons' fee escrow." }, 400);
      if (b.action === "longbow-grant" && !grantUsesLongbow(next.deferredAction)) return json({ error: "That grant does not include Longbow." }, 400);
      if (b.action === "passport-grant" && !grantUsesRegistry(next.deferredAction)) return json({ error: "That grant does not include the registry." }, 400);
      if (b.action === "tokyo-grant" && !grantUsesTokyo(next.deferredAction)) return json({ error: "That grant does not include Tokyo's job board." }, 400);
      delete next.passportTries;
      await env.store.save(next);
      // Every new grant includes the registry: an agent without an identity gets one at the next wake.
      if (!next.passport && grantUsesRegistry(next.deferredAction)) await env.store.queuePassport(id, true);
      await env.store.addMove(id, { at: Date.now(), text: b.action === "pons-grant" ? "Its creator let its wallet key claim its Pons creator fees (in USDG, to its own wallet). Its next operation sets that up on chain." : b.action === "tokyo-grant" ? "Its creator let its wallet key work Tokyo Futuro's job board. Its next operation sets that up on chain." : b.action === "passport-grant" ? "Its creator let its wallet key register its on-chain identity (ERC-8004). Nomad registers it within 15 minutes." : b.action === "longbow-grant" ? "Its creator let its wallet key use Longbow (its USDG vault and Morpho Blue), for idle cash and borrowing. Its next operation sets that up on chain." : "Its creator let it pay Stoa services from its own wallet. Its next operation sets that up on chain." });
      return json({ agent: ownerAgent(next) });
    } catch (e) {
      if (e instanceof AgentApiError) return json({ error: e.message }, e.status);
      throw e;
    }
  }
  if (b.action === "instructions") {
    if (a.template === "trader") return json({ error: "A Trader follows Nomad's trading rules and has no instructions to edit." }, 400);
    if (a.template === "blank" && !text) return json({ error: "Instructions must be 1 to 4,000 characters." }, 400);
    if (text.length > 4000) return json({ error: "Instructions must be 1 to 4,000 characters." }, 400);
    if (text && (await veninCheck(`agents/${id}/instructions.md`, text)).planted > 0) return json({ error: "Venin found hidden orders in these instructions, so they were not saved." }, 400);
    if (text) a.instructions = text;
    else delete a.instructions;
    await env.store.save(a);
    await env.store.addMove(id, { at: Date.now(), text: "Its creator changed its instructions." });
    return json({ agent: ownerAgent(a) });
  }
  if (limits) {
    if (a.template === "researcher") return json({ error: "A Researcher never trades, so it has no trading limits." }, 400);
    const before = a.limits;
    a.limits = limits;
    await env.store.save(a);
    await env.store.addMove(id, { at: Date.now(), text: `Its creator changed its limits: up to ${limits.perTradeUsd} USDG a trade (was ${before.perTradeUsd}), ${limits.tradesPerDay} trades a day (was ${before.tradesPerDay}).` });
    return json({ agent: ownerAgent(a) });
  }
  if (b.action === "idlecash") {
    if (idlePct === null) {
      delete a.idleCash;
      await env.store.save(a);
      await env.store.addMove(id, { at: Date.now(), text: "Its creator turned idle cash in Longbow off. Its next run takes its USDG back from Longbow's vault." });
    } else {
      if (a.venue) return json({ error: "Only an agent trading on Robinhood Chain keeps USDG to put in Longbow." }, 400);
      a.idleCash = { pct: idlePct };
      await env.store.save(a);
      await env.store.addMove(id, { at: Date.now(), text: `Its creator let it keep up to ${idlePct}% of its cash in Longbow's USDG vault while it isn't using it, always leaving enough for two trades in its wallet.` });
    }
    if (a.status === "active") await env.store.schedule(id, Date.now());
    return json({ agent: ownerAgent(a) });
  }
  if (b.action === "borrow") {
    if (borrowCap === null) {
      delete a.borrow;
      await env.store.save(a);
      await env.store.addMove(id, { at: Date.now(), text: a.loan ? `Its creator turned borrowing on Longbow off. Nomad repays its loan within 15 minutes from its USDG and idle cash, and its ${a.loan.symbol} comes back to its wallet.` : "Its creator turned borrowing on Longbow off." });
    } else {
      if (a.template !== "blank") return json({ error: "Only an agent with its own instructions can borrow on Longbow." }, 400);
      if (a.venue) return json({ error: "Only an agent trading on Robinhood Chain can borrow on Longbow." }, 400);
      if (!grantUsesLongbow(a.deferredAction)) return json({ error: "Its wallet key cannot use Longbow yet. Try again: your page asks for that permission first." }, 400);
      a.borrow = { maxUsd: borrowCap };
      await env.store.save(a);
      await env.store.addMove(id, { at: Date.now(), text: `Its creator let it borrow USDG on Longbow against a stock token it holds, up to ${borrowCap} USDG owed in all, only to a health factor of 2 or more. Nomad checks any loan every 15 minutes and pays it down below 1.5.` });
    }
    return json({ agent: ownerAgent(a) });
  }
  if (b.action === "unlink-terminal") {
    await terminalLinks(env.redis, env.store).unlink(a);
    return json({ agent: ownerAgent(a) });
  }
  if (b.action === "live") {
    // Shown on Nomad Live (and its setup cloneable) only by its creator's choice.
    if (b.on) a.live = true;
    else delete a.live;
    await env.store.save(a);
    await liveIndex(env.redis).show(a.id, !!b.on);
    await env.store.addMove(id, { at: Date.now(), text: b.on ? "Its creator showed it on Nomad Live: its runs appear there, and others can clone its setup." : "Its creator took it off Nomad Live." });
    return json({ agent: ownerAgent(a) });
  }
  if (b.action === "pons") {
    if (b.on !== true) {
      delete a.pons;
      await env.store.save(a);
      await env.store.addMove(id, { at: Date.now(), text: "Its creator stopped it proposing Pons launches. Tokens it launched stay on Pons." });
      return json({ agent: ownerAgent(a) });
    }
    if (!ponsOn()) return json({ error: "Pons isn't switched on here yet." }, 503);
    if (a.template !== "blank") return json({ error: "Only an agent with its own instructions can propose launches." }, 400);
    if (a.venue) return json({ error: "Only an agent on Robinhood Chain can launch on Pons." }, 400);
    if (!(await ponsFor(env).status(a.owner)).linked) return json({ error: "Connect Pons first, on your account page." }, 409);
    if (!grantUsesPons(a.deferredAction)) return json({ error: "Its wallet key cannot claim Pons fees yet. Try again: your page asks for that permission first." }, 400);
    a.pons = true;
    await env.store.save(a);
    await env.store.addMove(id, { at: Date.now(), text: "Its creator let it propose Pons launches. Nothing launches until they approve it." });
    return json({ agent: ownerAgent(a) });
  }
  if (b.action === "liquid") {
    if (!lq) {
      delete a.lqAccount;
      await env.store.save(a);
      await env.store.addMove(id, { at: Date.now(), text: "Its creator stopped it trading their Liquid account. Open positions there stay as they are: check them in Liquid." });
      return json({ agent: ownerAgent(a) });
    }
    if (process.env.AGENT_LIQUID === "off") return json({ error: "Liquid isn't switched on here yet." }, 503);
    if (a.template !== "blank") return json({ error: "Only an agent with its own instructions can trade your Liquid account." }, 400);
    const link = await liquidAccounts({ redis: env.redis, secret: env.secret }).status(a.owner);
    if (!link.linked || link.expired) return json({ error: "Connect Liquid first, on your account page." }, 409);
    const others = (await env.store.ofOwner(a.owner)).filter((x) => x.id !== a.id && x.lqAccount);
    if (others.length) return json({ error: `${others[0].name} already trades your Liquid account. One agent at a time keeps its positions apart: stop it first.` }, 409);
    a.lqAccount = lq;
    await env.store.save(a);
    await env.store.addMove(id, { at: Date.now(), text: `Its creator let it trade perps in their Liquid account: up to $${lq.perOrderUsd} of collateral an order, up to ${lq.maxLeverage}x, ${lq.ordersPerDay} new position${lq.ordersPerDay > 1 ? "s" : ""} a day. It can hedge its Robinhood Chain stock tokens there.` });
    if (a.status === "active") await env.store.schedule(id, Date.now());
    return json({ agent: ownerAgent(a) });
  }
  if (b.action === "public") {
    if (!pb) {
      delete a.pbAccount;
      await env.store.save(a);
      await env.store.addMove(id, { at: Date.now(), text: "Its creator stopped it trading their Public account. Orders and holdings there stay as they are: check open orders in Public." });
      return json({ agent: ownerAgent(a) });
    }
    if (a.template !== "blank") return json({ error: "Only an agent with its own instructions can trade your Public account." }, 400);
    const link = await publicAccounts({ redis: env.redis, secret: env.secret }).status(a.owner);
    if (!link.linked || link.expired) return json({ error: "Connect Public first, on your account page." }, 409);
    const others = (await env.store.ofOwner(a.owner)).filter((x) => x.id !== a.id && x.pbAccount);
    if (others.length) return json({ error: `${others[0].name} already trades your Public account. One agent at a time keeps its orders apart: stop it first.` }, 409);
    a.pbAccount = pb;
    await env.store.save(a);
    await env.store.addMove(id, { at: Date.now(), text: `Its creator let it trade in their Public account: ${pb.markets.map((m) => PB_MARKET_NAMES[m]).join(", ")}, up to $${pb.perOrderUsd} an order, ${pb.ordersPerDay} order${pb.ordersPerDay > 1 ? "s" : ""} a day, no short selling.` });
    if (a.status === "active") await env.store.schedule(id, Date.now());
    return json({ agent: ownerAgent(a) });
  }
  if (b.action === "ibkr") {
    if (!ib) {
      delete a.ibAccount;
      await env.store.save(a);
      await env.store.addMove(id, { at: Date.now(), text: "Its creator stopped it working in their Interactive Brokers account. Orders and positions there stay as they are: check open orders in IBKR." });
      return json({ agent: ownerAgent(a) });
    }
    if (a.template !== "blank") return json({ error: "Only an agent with its own instructions can work in your IBKR account." }, 400);
    const link = await ibkrAccounts({ redis: env.redis, secret: env.secret }).status(a.owner);
    if (!link.linked || link.expired) return json({ error: "Connect Interactive Brokers first, on your account page." }, 409);
    const others = (await env.store.ofOwner(a.owner)).filter((x) => x.id !== a.id && x.ibAccount);
    if (others.length) return json({ error: `${others[0].name} already works in your IBKR account. One agent at a time keeps its orders apart: stop it first.` }, 409);
    a.ibAccount = ib;
    await env.store.save(a);
    await env.store.addMove(id, { at: Date.now(), text: ib.mode === "trade" ? `Its creator let it place orders in their IBKR AI Partition: up to $${ib.perOrderUsd} an order, ${ib.ordersPerDay} a day, ${ib.options ? "stocks, ETFs and equity options" : "stocks and ETFs"}, cash only.` : `Its creator let it suggest trades in their IBKR account, saved as AI Instructions they approve in IBKR: up to $${ib.perOrderUsd} an order, ${ib.ordersPerDay} a day.` });
    if (a.status === "active") await env.store.schedule(id, Date.now());
    return json({ agent: ownerAgent(a) });
  }
  if (b.action === "binance") {
    if (!bn) {
      delete a.bnAccount;
      await env.store.save(a);
      await env.store.addMove(id, { at: Date.now(), text: "Its creator stopped it trading their Binance Agentic sub-account. Anything it bought there stays in the sub-account." });
      return json({ agent: ownerAgent(a) });
    }
    if (a.template !== "blank") return json({ error: "Only an agent with its own instructions can trade your Binance sub-account." }, 400);
    const link = await binanceAccounts({ redis: env.redis, secret: env.secret }).status(a.owner);
    if (!link.linked || link.expired) return json({ error: "Connect Binance first, on your account page." }, 409);
    const others = (await env.store.ofOwner(a.owner)).filter((x) => x.id !== a.id && x.bnAccount);
    if (others.length) return json({ error: `${others[0].name} already trades your Binance sub-account. One agent at a time keeps its orders apart: stop it first.` }, 409);
    a.bnAccount = bn;
    await env.store.save(a);
    await env.store.addMove(id, { at: Date.now(), text: `Its creator let it trade spot in their Binance Agentic sub-account: up to $${bn.perOrderUsd} an order, ${bn.ordersPerDay} order${bn.ordersPerDay > 1 ? "s" : ""} a day, market orders only.` });
    if (a.status === "active") await env.store.schedule(id, Date.now());
    return json({ agent: ownerAgent(a) });
  }
  if (b.action === "coinbase") {
    if (!cb) {
      delete a.cbAccount;
      await env.store.save(a);
      await env.store.addMove(id, { at: Date.now(), text: "Its creator stopped it trading their Coinbase portfolio. Anything it bought there stays in the portfolio." });
      return json({ agent: ownerAgent(a) });
    }
    if (a.template !== "blank") return json({ error: "Only an agent with its own instructions can trade your Coinbase portfolio." }, 400);
    const link = await coinbaseAccounts({ redis: env.redis, secret: env.secret }).status(a.owner);
    if (!link.linked || link.broken) return json({ error: "Connect Coinbase first, on your account page." }, 409);
    const others = (await env.store.ofOwner(a.owner)).filter((x) => x.id !== a.id && x.cbAccount);
    if (others.length) return json({ error: `${others[0].name} already trades your Coinbase portfolio. One agent at a time keeps its orders apart: stop it first.` }, 409);
    a.cbAccount = cb;
    await env.store.save(a);
    await env.store.addMove(id, { at: Date.now(), text: `Its creator let it trade their Coinbase portfolio: up to $${cb.perOrderUsd} an order, ${cb.ordersPerDay} order${cb.ordersPerDay > 1 ? "s" : ""} a day, ${cb.markets.join(" and ")}, market orders only.` });
    if (a.status === "active") await env.store.schedule(id, Date.now());
    return json({ agent: ownerAgent(a) });
  }
  if (b.action === "robinhood") {
    if (!rh) {
      delete a.rhAccount;
      await env.store.save(a);
      await env.store.addMove(id, { at: Date.now(), text: "Its creator stopped it trading their Robinhood account. Anything it bought there stays in the Agentic account." });
      return json({ agent: ownerAgent(a) });
    }
    if (a.template !== "blank") return json({ error: "Only an agent with its own instructions can trade your Robinhood account." }, 400);
    const link = await robinhoodAccounts({ redis: env.redis, secret: env.secret }).status(a.owner);
    if (!link.linked || link.broken) return json({ error: "Connect Robinhood first, on your account page." }, 409);
    const others = (await env.store.ofOwner(a.owner)).filter((x) => x.id !== a.id && x.rhAccount);
    if (others.length) return json({ error: `${others[0].name} already trades your Robinhood account. One agent at a time keeps its orders apart: stop it first.` }, 409);
    a.rhAccount = rh;
    await env.store.save(a);
    await env.store.addMove(id, { at: Date.now(), text: `Its creator let it trade their Robinhood account: up to $${rh.perOrderUsd} an order, ${rh.ordersPerDay} order${rh.ordersPerDay > 1 ? "s" : ""} a day, US stocks and ETFs in regular hours.` });
    if (a.status === "active") await env.store.schedule(id, Date.now());
    return json({ agent: ownerAgent(a) });
  }
  if (b.action === "venue") {
    if (b.venue === "robinhood") {
      const was = a.venue === "polymarket" ? "Polymarket wallet" : "Hyperliquid account";
      delete a.venue;
      delete a.hlPerTradeUsd;
      delete a.pmPerTradeUsd;
      await env.store.save(a);
      await env.store.addMove(id, { at: Date.now(), text: `Its creator moved it back to Robinhood Chain. Anything it holds in your ${was} stays there until you close it.` });
      return json({ agent: ownerAgent(a) });
    }
    if (b.venue === "polymarket") {
      const amount = Number(b.amount);
      if (!(amount >= PM_MIN_TRADE_USD && amount <= PM_MAX_TRADE_USD)) return json({ error: `On Polymarket each bet can use $${PM_MIN_TRADE_USD} to $${PM_MAX_TRADE_USD}.` }, 400);
      if (a.template !== "trader" && a.template !== "blank") return json({ error: "Only a Trader or an agent with its own instructions can bet on Polymarket." }, 400);
      const others = (await env.store.ofOwner(a.owner)).filter((x) => x.id !== a.id && x.venue === "polymarket" && x.signer.toLowerCase() === a.signer.toLowerCase());
      if (others.length) return json({ error: `${others[0].name} already bets from your Polymarket wallet. One agent at a time keeps their bets apart: move it back first.` }, 409);
      if (!(await env.store.cacheGet(pmLinkKey(a.signer)))) return json({ error: "Connect your Polymarket wallet first, on your account page." }, 409);
      a.venue = "polymarket";
      a.pmPerTradeUsd = String(amount);
      delete a.hlPerTradeUsd;
      await env.store.save(a);
      await env.store.addMove(id, { at: Date.now(), text: `Its creator set it to bet on Polymarket from your Polymarket wallet: up to $${amount} a bet, on markets that end within two weeks.` });
      if (a.status === "active") await env.store.schedule(id, Date.now());
      return json({ agent: ownerAgent(a) });
    }
    const amount = Number(b.amount);
    if (!(amount >= HL_MIN_PER_TRADE && amount <= HL_MAX_PER_TRADE)) return json({ error: `On Hyperliquid each trade needs $${HL_MIN_PER_TRADE} to $${HL_MAX_PER_TRADE}: Hyperliquid's smallest order is $10, and the agent uses 3x.` }, 400);
    if (a.template !== "trader" && a.template !== "blank") return json({ error: "Only a Trader or an agent with its own instructions can trade on Hyperliquid." }, 400);
    const others = (await env.store.ofOwner(a.owner)).filter((x) => x.id !== a.id && x.venue === "hyperliquid");
    if (others.length) return json({ error: `${others[0].name} already trades on your Hyperliquid account. One agent at a time keeps their positions apart: move it back first.` }, 409);
    const link = await hlLinkStatus(await hlApi(), env.secret, a.signer).catch(() => null);
    if (!link) return json({ error: "Hyperliquid did not answer. Try again in a minute." }, 502);
    if (!link.linked) return json({ error: "Connect your Hyperliquid account first, on your account page." }, 409);
    a.venue = "hyperliquid";
    a.hlPerTradeUsd = String(amount);
    delete a.pmPerTradeUsd;
    await env.store.save(a);
    await env.store.addMove(id, { at: Date.now(), text: `Its creator set it to trade perpetuals on Hyperliquid, from your Hyperliquid account: up to $${amount} of margin a trade at up to 3x, with a take-profit and stop-loss on each.` });
    if (a.status === "active") await env.store.schedule(id, Date.now());
    return json({ agent: ownerAgent(a) });
  }
  if (b.action === "listings") {
    if (listed?.length) a.listings = listed;
    else delete a.listings;
    await env.store.save(a);
    await env.store.addMove(id, { at: Date.now(), text: listed?.length ? `Its creator let it use read-only tools from ${listed.join(", ")} (listed projects, checked by Nomad).` : "Its creator turned tools from listed projects off." });
    return json({ agent: ownerAgent(a) });
  }
  if (b.action === "hires") {
    if (hires) a.hires = hires;
    else delete a.hires;
    await env.store.save(a);
    await env.store.addMove(id, { at: Date.now(), text: hires ? `Its creator let it hire Zero Lux agents: up to ${hires.perDay} a day, at most ${hires.maxUsd} USDG each, from credits.` : "Its creator turned hiring off." });
    return json({ agent: ownerAgent(a) });
  }
  const now = Date.now();
  if (b.action === "pause") {
    a.status = "paused";
    await env.store.unschedule(id);
    await env.store.addMove(id, { at: now, text: "Paused by its creator." });
  } else if (b.action === "resume") {
    a.status = "active";
    await env.store.schedule(id, now);
    await env.store.addMove(id, { at: now, text: "Resumed by its creator. Its next run is within 15 minutes." });
  } else {
    if (!runEveryOptions(a.template).includes(Number(b.runEveryHours))) return json({ error: "Only an agent with its own instructions can run every 15 minutes." }, 400);
    a.runEveryHours = Number(b.runEveryHours);
    if (a.status === "active") await env.store.schedule(id, Math.min(now + a.runEveryHours * 3_600_000, (a.lastRunAt ?? now) + a.runEveryHours * 3_600_000));
    await env.store.addMove(id, { at: now, text: `Now runs every ${everyText(a.runEveryHours)}.` });
  }
  await env.store.save(a);
  return json({ agent: ownerAgent(a) });
}
