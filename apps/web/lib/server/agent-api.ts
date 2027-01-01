/** What the agent routes share: building the runner from the deployment's settings, and checking a registration. */
import { createWalletClient, decodeEventLog, encodeFunctionData, erc20Abi, getAddress, http, isAddress, parseAbi, verifyMessage, type Address, type Hex } from "viem";
import { toModularAccountV2 } from "@alchemy/smart-accounts";
import { AGENTS_CONTRACT } from "../economy";
import { INSTRUCTIONS_MAX } from "../agents/shared";
import { AGENT_FEE_USD, agentPackage, BURN_ADDRESS, registerMessage, runEveryOptions, SESSION_DAYS, TEMPLATES, validLimits, type AgentRecord, type Move, type RunRecord, type Template } from "../agents/shared";
import { NOMAD, PUBLIC_RPC, STOA_ROUTER, TREASURY, USDG } from "../accounts/chain";
import { grantSigns, grantUsesLongbow, grantUsesPons, grantUsesRegistry, grantUsesTokyo } from "../agents/wallet";
import { redisFromEnv, type RedisLike } from "../redis";
import { balanceOf as creditBalance, chargeRun, gasCharge, refundRun } from "./credits";
import { ethUsd, sponsorDeps } from "./account-routes";
import { listingStore } from "./listings";
import { directoryListing } from "./directory-tools";
import { agentStore, type AgentStore } from "./agents-store";
import { alertWorthy } from "./telegram";
import { hlApi, type HlApi } from "./hyperliquid";
import { robinhoodAccounts } from "./robinhood-account";
import { coinbaseAccounts } from "./coinbase-account";
import { ibkrAccounts } from "./ibkr-account";
import { publicAccounts } from "./public-account";
import { liquidAccounts } from "./liquid-account";
import { ponsFor, ponsOn } from "./pons-env";
import { ESCROW_ABI, PONS_ESCROW, PONS_PAIR } from "../pons/shared";
import { randomBytes } from "node:crypto";
import { binanceData, bnActSignature } from "./binance";
import { longbowVault } from "./longbow-vault";
import { longbowLoans, type LongbowMarket } from "./longbow-loans";
import { longbowClient } from "./longbow";
import { tokyoApi } from "./tokyo";
import { tensorgrid, type TensorGrid } from "./tensorgrid";
import { TENSORGRID_PAY_TO } from "../tensorgrid/shared";
import { raetoAccounts } from "./raeto-account";
import { raetoAi } from "./raeto-ai";
import { IDENTITY_ABI, IDENTITY_REGISTRY, passportUrl } from "../erc8004/shared";
import { nomadAiHlTick } from "./nomad-ai-hl";
import { actSignature, pmApi, pmLinkKey, remotePmApi, type PmLink, type PmOp } from "./polymarket";
import { WEBSITE } from "../site";
import { telegramAlerter } from "./telegram-env";
import { agentSender, expectedAgentWallet, mainAccountOf, serverClient } from "./agent-exec";
import { gemini, type ResearchLimits } from "./gemini";
import { toolKit, type ExtraTool } from "./agent-tools";
import { veninCheck } from "./venin-check";
import { ODDSENGINE_DAILY_CAP, oddsEngine, type OddsVerdict } from "./oddsengine";
import { rushrSafety } from "./rushr";
import { idlex } from "./idlex";
import { idlexPayer, runnerSecret, sessionSigner } from "./runner-keys";
import { buildCandidates, buildStockCandidates, type RunnerDeps } from "./runner";
import { stoa } from "./stoa";
import { zerolux, ZEROLUX_FACTORY_ABI } from "./zerolux";
import { stoaServices, USDG_3009_ABI, USDG_3009_BYTES_ABI, type PayWallet, type SignedAuthorization } from "./stoa-services";
import { robinhood } from "../accounts/client";
import { isBetaTester } from "./beta";
import { CREATE_BETA_ONLY } from "../agents/beta";
import { bountyEnv } from "./bounty-env";

export class AgentApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export function agentEnv() {
  const redis = redisFromEnv();
  const secret = runnerSecret();
  const sp = sponsorDeps();
  const bundlerUrl = process.env.ALCHEMY_RPC_URL?.trim() ?? "";
  if (!redis || !secret || typeof sp === "string" || !bundlerUrl) return null;
  return { redis, secret, sponsor: sp.sponsor, credits: sp.credits, bundlerUrl, store: withAlerts(redis, agentStore(redis)) };
}

/** Calls the Stockholm Binance route for one agent, signed with the runner's secret. */
const bnActor = (secret: Hex, agentId: string) => async (op: Record<string, unknown>) => {
  const body = JSON.stringify({ ...op, agentId, at: Date.now() });
  const r = await fetch(`${process.env.NOMAD_SITE_URL?.trim() || WEBSITE}/api/binance/act`, { method: "POST", headers: { "content-type": "application/json", "x-nomad-act": bnActSignature(secret, body) }, body, cache: "no-store" });
  const j = (await r.json().catch(() => ({}))) as { result?: unknown; error?: string };
  if (!r.ok) throw new Error(j.error ?? `Binance's route answered ${r.status}`);
  return j.result;
};

/** Calls the Stockholm executor for one agent, signed with the runner's secret. */
const pmActor = (secret: Hex, agentId: string) => async (op: PmOp) => {
  const body = JSON.stringify({ ...op, agentId, at: Date.now() });
  const r = await fetch(`${process.env.NOMAD_SITE_URL?.trim() || WEBSITE}/api/polymarket/act`, { method: "POST", headers: { "content-type": "application/json", "x-nomad-act": actSignature(secret, body) }, body, cache: "no-store" });
  const j = (await r.json().catch(() => ({}))) as { result?: unknown; error?: string };
  if (!r.ok) throw new Error(j.error ?? `the Polymarket executor answered ${r.status}`);
  return j.result;
};

let hlApiP: Promise<HlApi> | null = null;
const memoHl = () => (hlApiP ??= hlApi().catch((e) => ((hlApiP = null), Promise.reject(e))));

/** Nomad AI's own Hyperliquid trading, on the same schedule as hosted agents (lib/server/nomad-ai-hl.ts). */
export async function nomadAiHyperliquid(env: NonNullable<ReturnType<typeof agentEnv>>, deps: RunnerDeps) {
  if (process.env.AGENT_HYPERLIQUID === "off" || process.env.NOMAD_AI_HYPERLIQUID === "off") return { ran: false as const, why: "off" };
  const ai = deps.ai;
  return nomadAiHlTick({ cache: env.store, api: await memoHl(), secret: env.secret, now: Date.now(), ask: ai ? (p, sys) => ai.ask(p, sys) : null });
}

/** The store, with its creator's Telegram (when linked) told about trades, reports and stopped runs as they are saved. */
function withAlerts(redis: RedisLike, store: AgentStore): AgentStore {
  const alert = telegramAlerter(redis);
  if (!alert) return store;
  const add = store.addMove;
  return {
    ...store,
    async addMove(id: string, m: Move) {
      await add(id, m);
      if (!alertWorthy(m)) return;
      const a = await store.get(id).catch(() => null);
      if (a) await alert(a, m);
    }
  };
}

/** OddsEngine for agents, within a daily number of scans for all agents together, so Nomad's balance is never run down. */
export function cappedOddsEngine(store: { count(key: string, ttlSeconds: number): Promise<number> }, oe: { name: string; scanToken(t: Address): Promise<OddsVerdict | null> }, cap = Number(process.env.ODDSENGINE_DAILY_CAP) || ODDSENGINE_DAILY_CAP) {
  return {
    name: oe.name,
    async scanToken(token: Address): Promise<OddsVerdict | null> {
      const n = await store.count(`odds-scans:${new Date().toISOString().slice(0, 10)}`, 2 * 86400);
      if (n > cap) return { facts: [], context: "", skipped: true };
      return oe.scanToken(token);
    }
  };
}

export function runnerDeps(env: NonNullable<ReturnType<typeof agentEnv>>, now = () => Date.now()): RunnerDeps {
  const s = stoa();
  const client = serverClient();
  const erc20 = parseAbi(["function balanceOf(address) view returns (uint256)"]);
  const decimalsAbi = parseAbi(["function decimals() view returns (uint8)"]);
  const idlexOn = process.env.AGENT_IDLEX !== "off";
  const key = process.env.GEMINI_API_KEY?.trim();
  const g = key ? gemini(key, { model: process.env.GEMINI_MODEL?.trim() }) : null;
  const toolsOn = process.env.AGENT_TOOLS !== "off";
  const b = bountyEnv();
  return {
    store: env.store,
    now,
    credits: {
      available: async (owner) => (await creditBalance(env.credits, owner)).micros.available,
      charge: (owner, micros) => chargeRun(env.credits, owner, micros),
      refund: (owner, micros) => refundRun(env.credits, owner, micros)
    },
    balanceOf: (token, holder) => client.readContract({ address: token, abi: erc20, functionName: "balanceOf", args: [holder] }),
    quote: s.quote,
    candidates: () => buildCandidates(s, env.store, (a) => rushrSafety(a)),
    stockCandidates: () => buildStockCandidates(s, env.store, async (a) => Number(await client.readContract({ address: a, abi: decimalsAbi, functionName: "decimals" }))),
    sender: (agent) => agentSender(agent, env.secret, env.sponsor, env.bundlerUrl),
    // Hyperliquid, loaded only when an agent trades there; AGENT_HYPERLIQUID=off turns it off.
    hl: process.env.AGENT_HYPERLIQUID === "off" ? null : { api: memoHl, secret: env.secret },
    // Polymarket: reads from here, orders through the Stockholm executor (app/api/polymarket/act).
    pm: process.env.AGENT_POLYMARKET === "off" ? null : { link: (a) => env.store.cacheGet<PmLink>(pmLinkKey(a.signer)), api: async (a) => remotePmApi(await pmApi(), pmActor(env.secret, a.id)) },
    // Longbow's USDG vault, for agents whose creators keep idle cash there; AGENT_LONGBOW_VAULT=off turns it off.
    vault: process.env.AGENT_LONGBOW_VAULT === "off" ? null : longbowVault(client as unknown as Parameters<typeof longbowVault>[0], USDG),
    // AI through the creator's Raeto account, for agents set to use it; AGENT_RAETO=off turns it off.
    aiFor:
      process.env.AGENT_RAETO === "off"
        ? null
        : async (agent) => {
            if (!agent.raeto) return null;
            const accounts = raetoAccounts({ redis: env.redis, secret: env.secret });
            const r = raetoAi(await accounts.token(agent.owner), agent.raeto.model, { onUnauthorized: () => void accounts.markBroken(agent.owner) });
            return { name: r.name, ask: r.ask, problem: r.problem, ...(toolsOn ? { withTools: (prompt: string, system: string, limits?: ResearchLimits, extra?: ExtraTool[]) => r.withTools(prompt, system, toolKit({ cache: env.store, extra }), limits) } : {}) };
          },
    // Tokyo Futuro city jobs, for agents whose creators turn them on; AGENT_TOKYO=off turns it off.
    tokyo:
      process.env.AGENT_TOKYO === "off"
        ? null
        : {
            api: tokyoApi(),
            async sign(agent, message) {
              if (!signingAllowed(agent)) throw new Error("its wallet key may not sign for it now");
              const acct = await toModularAccountV2({ client, owner: sessionSigner(env.secret, agent.account), accountAddress: agent.account, signerEntity: { entityId: agent.sessionEntityId, isGlobalValidation: false } });
              return acct.signMessage({ message });
            },
            deployed: async (address) => !!(await client.getCode({ address })),
            async block(n) {
              const b = await client.getBlock({ blockNumber: n });
              return `Block ${b.number}: hash ${b.hash}, time ${new Date(Number(b.timestamp) * 1000).toISOString()} (unix ${b.timestamp}), ${b.transactions.length} transactions, gas used ${b.gasUsed}, gas limit ${b.gasLimit}${b.baseFeePerGas !== null && b.baseFeePerGas !== undefined ? `, base fee ${b.baseFeePerGas} wei` : ""}, miner ${b.miner}, parent ${b.parentHash}.`;
            }
          },
    // ERC-8004 identities, registered from each agent's own wallet; AGENT_PASSPORTS=off turns it off.
    passport: process.env.AGENT_PASSPORTS === "off" ? null : (agent) => registerPassport(agent, async (calls) => (await agentSender(agent, env.secret, env.sponsor, env.bundlerUrl)).send(calls), (hash) => client.waitForTransactionReceipt({ hash, timeout: 90_000 })),
    // Longbow's markets, for agents whose creators let them borrow; AGENT_LONGBOW_BORROW=off turns it off.
    loans: process.env.AGENT_LONGBOW_BORROW === "off" ? null : longbowLoans({ client: client as unknown as Parameters<typeof longbowLoans>[0]["client"], usdg: USDG, market: (symbol) => longbowMarket(symbol) }),
    // Robinhood (the brokerage), for agents their creators set to trade their Agentic account; AGENT_ROBINHOOD=off turns it off.
    rh: process.env.AGENT_ROBINHOOD === "off" ? null : { session: (owner: Address) => robinhoodAccounts({ redis: env.redis, secret: env.secret }).session(owner) },
    // Coinbase, for agents their creators set to trade their portfolio with the trade-only key they connected; AGENT_COINBASE=off turns it off.
    cb: process.env.AGENT_COINBASE === "off" ? null : { api: (owner: Address) => coinbaseAccounts({ redis: env.redis, secret: env.secret }).api(owner) },
    // Binance, for agents their creators set to trade their Agentic sub-account; account calls go through Stockholm. AGENT_BINANCE=off turns it off.
    bn: process.env.AGENT_BINANCE === "off" ? null : { act: (agent: AgentRecord) => bnActor(env.secret, agent.id), data: binanceData({ cache: env.store }) },
    // Interactive Brokers, for agents their creators set to suggest or place trades in the IBKR account they connected; AGENT_IBKR=off turns it off.
    ib: process.env.AGENT_IBKR === "off" ? null : { session: (owner: Address) => ibkrAccounts({ redis: env.redis, secret: env.secret }).session(owner), clientId: () => `nomad${randomBytes(6).toString("hex")}` },
    // Public.com, for agents their creators set to trade the brokerage account they connected; AGENT_PUBLIC=off turns it off.
    pb: process.env.AGENT_PUBLIC === "off" ? null : { session: (owner: Address) => publicAccounts({ redis: env.redis, secret: env.secret }).session(owner) },
    lq: process.env.AGENT_LIQUID === "off" ? null : { session: (owner: Address) => liquidAccounts({ redis: env.redis, secret: env.secret }).session(owner) },
    // Pons, for agents whose creators let them propose launches and send them the fees; AGENT_PONS=off turns it off.
    pons: ponsOn() ? { ...ponsFor(env), fees: (account: Address) => client.readContract({ address: PONS_ESCROW, abi: ESCROW_ABI, functionName: "balanceOfToken", args: [account, PONS_PAIR] }) } : null,
    // Each research question gets its own tool kit, so its sources are only the services that answered it.
    ai: g ? { name: g.name, ask: g.ask, spentMicros: g.spentMicros, problem: g.problem, ...(toolsOn ? { withTools: (prompt: string, system: string, limits?: ResearchLimits, extra?: ExtraTool[]) => g.withTools(prompt, system, toolKit({ cache: env.store, extra }), limits) } : {}) } : null,
    ...(b ? { bounties: { tasks: (a: AgentRecord) => b.tasks(a), submit: (a: AgentRecord, id: string, text: string, rec: RunRecord) => b.submitHosted(a, id, text, rec) } } : {}),
    venin: (path, text) => veninCheck(path, text),
    // Read-only tools from listed projects, for agents whose creators chose them; AGENT_LISTINGS=off turns it off.
    ...(process.env.AGENT_LISTINGS === "off" ? {} : { listings: (ids: string[]) => Promise.all(ids.slice(0, 3).map(async (id) => (await listingStore(env.redis).get(id).catch(() => null)) ?? (await directoryListing(env.redis, id).catch(() => null)))) }),
    ...(process.env.ODDSENGINE_API_KEY?.trim() ? { oddsEngine: cappedOddsEngine(env.store, oddsEngine(process.env.ODDSENGINE_API_KEY.trim())) } : {}),
    idlex: idlexOn ? idlex(idlexPayer(env.secret)) : null,
    // Hires are paid from the same small x402 wallet as Idlex jobs, and taken from the creator's credits first.
    // Stoa's agent services are paid from the same wallet, which also sends the payment (its gas is the creator's).
    stoa: process.env.AGENT_STOA_SERVICES !== "off" ? payStoa(idlexPayer(env.secret)) : null,
    // An agent whose session key can sign pays Stoa from its own USDG; the x402 wallet still sends it.
    ownWallet: {
      wallet: (agent) => agentPayWallet(agent, env.secret),
      setup: (agent) => setUpPaying(env, agent)
    },
    gasMicros: async (wei) => gasCharge(wei, await ethUsd()),
    // TensorGrid: a free contract check for every agent and, under paid help, jobs paid from the agent's own wallet;
    // AGENT_TENSORGRID=off turns it off.
    tensorgrid: process.env.AGENT_TENSORGRID === "off" ? null : nomadTensorGrid(env.secret),
    zerolux: process.env.AGENT_ZEROLUX !== "off" ? zerolux(idlexPayer(env.secret), { isAgentWallet: (factory, wallet) => client.readContract({ address: factory, abi: ZEROLUX_FACTORY_ABI, functionName: "isAgentWallet", args: [wallet] }) }) : null
  };
}

/**
 * What anyone may see of an agent: its name, kind, limits and wallet. Never its signed grant, its instructions, what
 * it is waiting for, or its moves and reports: those are for its creator (ownerAgent, behind a signature).
 */
export function publicAgent(a: AgentRecord) {
  const { deferredAction: _d, prevSession: _s, instructions, pendingJob: _p, pendingHire: _h, rhAccount: _r, cbAccount: _c, bnAccount: _b, ibAccount: _i, pbAccount: _pb, lqAccount: _lq, pons: _po, terminal: _t, closed, ...rest } = a;
  // Whether its runner key may use Longbow, read from its grant itself (a grant naming the wrong contracts does not count).
  return { ...rest, ...(a.live && closed ? { closed } : {}), hasInstructions: !!instructions, sessionLongbow: grantUsesLongbow(a.deferredAction), sessionRegistry: grantUsesRegistry(a.deferredAction), sessionTokyo: !!a.sessionSigns && grantUsesTokyo(a.deferredAction), sessionPons: grantUsesPons(a.deferredAction) };
}

/** What the agent's creator sees: the public view plus what it is waiting for. */
export function ownerAgent(a: AgentRecord) {
  const p = a.pendingJob;
  return { ...publicAgent(a), ...(a.rhAccount ? { rhAccount: a.rhAccount } : {}), ...(a.cbAccount ? { cbAccount: a.cbAccount } : {}), ...(a.bnAccount ? { bnAccount: a.bnAccount } : {}), ...(a.ibAccount ? { ibAccount: a.ibAccount } : {}), ...(a.pbAccount ? { pbAccount: a.pbAccount } : {}), ...(a.lqAccount ? { lqAccount: a.lqAccount } : {}), ...(a.pons ? { pons: a.pons } : {}), ...(a.closed ? { closed: a.closed } : {}), ...(a.terminal ? { terminal: { device: a.terminal.device, at: a.terminal.at } } : {}), waitingFor: p ? (p.kind === "check" ? `a second opinion on ${p.symbol}` : "an answer from Idlex") : a.pendingHire ? `an answer from Zero Lux agent ${a.pendingHire.name}` : null };
}

const TRANSFER_EVENT = parseAbi(["event Transfer(address indexed from, address indexed to, uint256 value)"]);
const MINTED = parseAbi(["event Minted(uint256 indexed id, address indexed creator, bytes32 indexed packageHash, string name, string uri, uint256 price, uint256 fee, uint256 burned)"]);

export type Registration = {
  signer: string;
  salt: string;
  name: string;
  template: string;
  perTradeUsd: string;
  tradesPerDay: number;
  instructions?: string;
  runEveryHours: number;
  sessionEntityId: number;
  sessionDeadline: number;
  deferredAction: string;
  mintTx: string;
  signature: string;
  /** Stocks agents: the creator confirmed STOCKS_NOTICE. */
  stocksConfirmed?: boolean;
  /** A draft from `nomad deploy` whose terminal its creator chose to link to this agent. */
  terminalDraft?: string;
};

/**
 * The $5 creation fee paid in the mint's transaction (when the contract's own fee is 0): $NOMAD from the creator's
 * account to the burn address and the treasury, worth at least 90% of $5 at Stoa's price now (it moves), with at
 * least 15% of it burned. `nomadFor5` is the price check, for tests.
 */
export async function checkDollarFee(logs: readonly { address: string; data: Hex; topics: readonly Hex[] }[], from: Address, nomadFor5?: () => Promise<bigint>, agents = 1) {
  let burned = 0n;
  let toTreasury = 0n;
  for (const l of logs) {
    if (l.address.toLowerCase() !== NOMAD.toLowerCase()) continue;
    try {
      const ev = decodeEventLog({ abi: TRANSFER_EVENT, data: l.data, topics: l.topics as [Hex, ...Hex[]] });
      if (ev.args.from.toLowerCase() !== from.toLowerCase()) continue;
      if (ev.args.to.toLowerCase() === BURN_ADDRESS.toLowerCase()) burned += ev.args.value;
      else if (ev.args.to.toLowerCase() === TREASURY.toLowerCase()) toTreasury += ev.args.value;
    } catch {
      /* another event */
    }
  }
  const total = burned + toTreasury;
  let want: bigint;
  try {
    want = nomadFor5 ? await nomadFor5() : (await stoa().quote(USDG, NOMAD, BigInt(AGENT_FEE_USD) * 1_000_000n, TREASURY)).amountOut;
  } catch {
    throw new AgentApiError(503, "The price check is not answering. Your agent is minted and will be set up on your next visit.");
  }
  // $5 for every agent the transaction minted (80% of it at today's price, for the price moving since).
  if (total * 10n < want * 8n * BigInt(Math.max(1, agents)) || burned * 100n < total * 15n) throw new AgentApiError(402, "That mint did not pay the $5 creation fee, so the agent will not run.");
}

/** Checks a new agent against the chain (its mint, its owner, its wallet) and returns the record to store. */
export async function checkRegistration(env: NonNullable<ReturnType<typeof agentEnv>>, b: Registration, now = Date.now()): Promise<AgentRecord> {
  if (!AGENTS_CONTRACT) throw new AgentApiError(503, "Creating agents is not open yet.");
  if (!isAddress(b.signer)) throw new AgentApiError(400, "signer is not an address.");
  if (!/^\d{1,30}$/.test(String(b.salt)) || BigInt(b.salt) === 0n) throw new AgentApiError(400, "salt is not valid.");
  if (!/^0x[0-9a-fA-F]{64}$/.test(b.mintTx)) throw new AgentApiError(400, "mintTx is not a transaction hash.");
  if (!/^0x[0-9a-fA-F]{200,12000}$/.test(b.deferredAction)) throw new AgentApiError(400, "The session grant is not valid.");
  const name = String(b.name ?? "").trim();
  if (!name || name.length > 64) throw new AgentApiError(400, "The name must be 1 to 64 characters.");
  const template = b.template as Template;
  if (!TEMPLATES.includes(template)) throw new AgentApiError(400, "Unknown template.");
  // A Stocks agent only after its creator confirmed they may hold stock tokens where they live.
  if (template === "stocks" && b.stocksConfirmed !== true) throw new AgentApiError(400, "Confirm that you may hold stock tokens where you live.");
  // Its own instructions: required for a custom agent, optional for a Researcher or a Stocks agent (which then follow DEFAULT_RESEARCH or DEFAULT_STOCKS).
  const instructions = template === "trader" ? undefined : String(b.instructions ?? "").trim() || undefined;
  if (template === "blank" && !instructions) throw new AgentApiError(400, "Instructions must be 1 to 4,000 characters.");
  if (instructions && instructions.length > INSTRUCTIONS_MAX) throw new AgentApiError(400, "Instructions must be 1 to 4,000 characters.");
  let limits;
  try {
    limits = validLimits({ perTradeUsd: String(b.perTradeUsd), tradesPerDay: Number(b.tradesPerDay) });
  } catch (e) {
    throw new AgentApiError(400, (e as Error).message);
  }
  if (!runEveryOptions(String(b.template)).includes(Number(b.runEveryHours))) throw new AgentApiError(400, "Unknown schedule.");
  const entity = Number(b.sessionEntityId);
  if (!Number.isInteger(entity) || entity < 1 || entity > 1000) throw new AgentApiError(400, "The session grant is not valid.");
  const nowS = Math.floor(now / 1000);
  if (!(b.sessionDeadline > nowS && b.sessionDeadline <= nowS + (SESSION_DAYS + 1) * 86_400)) throw new AgentApiError(400, "The session grant has the wrong deadline.");

  const signer = getAddress(b.signer);
  const signed = typeof b.signature === "string" && (await verifyMessage({ address: signer, message: registerMessage(b.mintTx, BigInt(b.salt).toString()), signature: b.signature as Hex }).catch(() => false));
  if (!signed) throw new AgentApiError(403, "Only the agent's creator can register it.");
  const owner = await mainAccountOf(signer);
  // In the closed beta the site lets only beta testers create agents; this refuses anyone who went around it.
  if (CREATE_BETA_ONLY && !isBetaTester([signer, owner])) throw new AgentApiError(403, "Creating agents is in a closed beta right now.");
  const { address: account } = await expectedAgentWallet(signer, BigInt(b.salt));
  const pkg = agentPackage({ name, template, perTradeUsd: String(b.perTradeUsd), tradesPerDay: Number(b.tradesPerDay), ...(instructions ? { instructions } : {}), wallet: account });

  const receipt = await serverClient().getTransactionReceipt({ hash: b.mintTx as Hex }).catch(() => null);
  if (!receipt || receipt.status !== "success") throw new AgentApiError(409, "The mint is not on-chain yet. Try again in a moment.");
  let id: string | null = null;
  let contractFee = 0n;
  let mintsInTx = 0;
  for (const log of receipt.logs) {
    if (log.address.toLowerCase() !== AGENTS_CONTRACT.toLowerCase()) continue;
    try {
      const ev = decodeEventLog({ abi: MINTED, data: log.data, topics: log.topics });
      if (ev.args.creator.toLowerCase() === owner.toLowerCase() && ev.args.fee === 0n) mintsInTx += 1;
      if (ev.args.creator.toLowerCase() === owner.toLowerCase() && ev.args.packageHash.toLowerCase() === pkg.hash.toLowerCase()) {
        id = ev.args.id.toString();
        contractFee = ev.args.fee;
      }
    } catch {
      /* another event */
    }
  }
  if (!id) throw new AgentApiError(400, "That transaction did not mint this agent from this account.");
  // With no fee in the contract, the $5 is paid alongside the mint: check it was, with its burn, before running it.
  if (contractFee === 0n) await checkDollarFee(receipt.logs, owner, undefined, mintsInTx);
  return {
    id,
    name,
    template,
    limits,
    ...(instructions ? { instructions } : {}),
    runEveryHours: Number(b.runEveryHours),
    status: "active",
    owner: owner as Address,
    signer,
    account,
    salt: BigInt(b.salt).toString(),
    deferredAction: b.deferredAction as Hex,
    sessionAddress: sessionSigner(env.secret, account).address,
    sessionEntityId: entity,
    sessionDeadline: b.sessionDeadline,
    ...(grantSigns(b.deferredAction, entity) ? { sessionSigns: true } : {}),
    packageHash: pkg.hash,
    mintTx: b.mintTx as Hex,
    createdAt: now,
    ...(template === "stocks" ? { stocksConfirmedAt: now } : {})
  };
}

/**
 * Stoa's agent services, sent from Nomad's x402 wallet, which pays the gas: signed by that wallet itself, or by an
 * agent's own wallet (an ERC-1271 signature, simulated first so nothing is sent that would fail).
 */
/**
 * TensorGrid as the runner uses it. Contract checks are made as Nomad's own TensorGrid account: a smart wallet owned
 * by a key only Nomad's server holds (the one used to test TensorGrid on Dec 16, 2026), signed in so the checks count
 * per account. An agent's payment is simulated against USDG before it goes to TensorGrid.
 */
let tgClient: TensorGrid | null = null;
export function nomadTensorGrid(secret: Hex): TensorGrid {
  if (tgClient) return tgClient;
  const client = serverClient();
  const account = toModularAccountV2({ client, owner: sessionSigner(secret, "0x000000000000000000000000000000000000dEaD"), salt: 77n });
  tgClient = tensorgrid({
    account: {
      address: "0xC7d04A0CC86a6216F1b10900CE8f048E0abA25A4",
      signMessage: async (a) => (await account).signMessage(a)
    },
    async check(a) {
      await client.simulateContract({ account: TENSORGRID_PAY_TO, address: USDG, abi: USDG_3009_BYTES_ABI, functionName: "transferWithAuthorization", args: [a.from, a.to, a.value, a.validAfter, a.validBefore, a.nonce, a.signature] });
      return true;
    }
  });
  return tgClient;
}

function payStoa(payer: ReturnType<typeof idlexPayer>) {
  const client = serverClient();
  const wallet = createWalletClient({ account: payer, chain: robinhood, transport: http(PUBLIC_RPC) });
  const signedArgs = (a: SignedAuthorization) => [a.from, a.to, a.value, a.validAfter, a.validBefore, a.nonce, a.signature] as const;
  // Paid only when the receipt shows the USDG moving: USDG does not revert on an authorization already used, it just
  // moves nothing (seen on Nov 29, 2026).
  const settle = async (tx: Hex, want: { from: Address; to: Address; value: bigint }) => {
    const r = await client.waitForTransactionReceipt({ hash: tx, timeout: 60_000 });
    const moved = r.logs.some((l) => {
      if (l.address.toLowerCase() !== USDG.toLowerCase()) return false;
      try {
        const ev = decodeEventLog({ abi: TRANSFER_EVENT, data: l.data, topics: l.topics });
        return ev.args.from.toLowerCase() === want.from.toLowerCase() && ev.args.to.toLowerCase() === want.to.toLowerCase() && ev.args.value === want.value;
      } catch {
        return false;
      }
    });
    return { tx, ok: r.status === "success" && moved, gasWei: r.gasUsed * r.effectiveGasPrice };
  };
  return stoaServices(payer, {
    gasBalance: () => client.getBalance({ address: payer.address }),
    async submit(args) {
      return settle(await wallet.writeContract({ address: USDG, abi: USDG_3009_ABI, functionName: "transferWithAuthorization", args }), { from: args[0], to: args[1], value: args[2] });
    },
    async check(a) {
      await client.simulateContract({ account: payer.address, address: USDG, abi: USDG_3009_BYTES_ABI, functionName: "transferWithAuthorization", args: signedArgs(a) });
      return true;
    },
    async submitSigned(a) {
      return settle(await wallet.writeContract({ address: USDG, abi: USDG_3009_BYTES_ABI, functionName: "transferWithAuthorization", args: signedArgs(a) }), a);
    }
  });
}

/**
 * Whether Nomad may use the runner key's signing for this agent now. The wallet itself keeps accepting the key's
 * signature after the grant's deadline (the deadline limits operations only, not signatures: simulated on Nov 29,
 * 2026), so Nomad's code stops signing at the deadline.
 */
export const signingAllowed = (agent: AgentRecord, now = Date.now()) => !!agent.sessionSigns && now < agent.sessionDeadline * 1000;

/** An agent's own wallet as a Stoa payer: its session key signs for it, as the wallet's grant allows. */
export async function agentPayWallet(agent: AgentRecord, secret: Hex, now = Date.now()): Promise<PayWallet | null> {
  if (!signingAllowed(agent, now)) return null;
  const acct = await toModularAccountV2({
    client: serverClient(),
    owner: sessionSigner(secret, agent.account),
    accountAddress: agent.account,
    signerEntity: { entityId: agent.sessionEntityId, isGlobalValidation: false }
  });
  return { address: agent.account, signTypedData: (td) => acct.signTypedData(td) };
}

/** Whether an agent's wallet is on chain and its runner key's signature for it is accepted (ERC-1271), right now. */
export async function walletCanSign(agent: AgentRecord, secret: Hex): Promise<boolean> {
  if (!signingAllowed(agent)) return false;
  const client = serverClient();
  // Only a deployed wallet: USDG does not take the wrapped signature of one that is not on chain yet (ERC-6492).
  if (!(await client.getCode({ address: agent.account }))) return false;
  const acct = await toModularAccountV2({ client, owner: sessionSigner(secret, agent.account), accountAddress: agent.account, signerEntity: { entityId: agent.sessionEntityId, isGlobalValidation: false } });
  const message = `Nomad: can the runner sign for ${agent.account.toLowerCase()}`;
  return client.verifyMessage({ address: agent.account, message, signature: await acct.signMessage({ message }) });
}

/**
 * Changes an agent's grant fields on the copy a run holds and on the stored record, so a change its creator made in
 * the meantime (a pause, new limits) is kept.
 */
async function changeGrant(env: Pick<NonNullable<ReturnType<typeof agentEnv>>, "store">, agent: AgentRecord, change: (a: AgentRecord) => void) {
  change(agent);
  const latest = await env.store.get(agent.id);
  if (!latest) return;
  change(latest);
  await env.store.save(latest);
}

const rollBack = (a: AgentRecord) => {
  if (!a.prevSession) return;
  a.deferredAction = a.prevSession.deferredAction;
  a.sessionEntityId = a.prevSession.entityId;
  a.sessionDeadline = a.prevSession.deadline;
  if (a.prevSession.signs) a.sessionSigns = true;
  else delete a.sessionSigns;
  delete a.prevSession;
};

/**
 * Makes sure an agent's wallet can sign payments. If it cannot yet, one operation that changes nothing (it sets the
 * wallet's USDG allowance for Stoa's router to 0; a swap approves what it needs again) deploys the wallet if needed
 * and installs the grant with it; its gas is the creator's, like any of the agent's operations; at most once a day.
 * Signing is then checked again. A re-granted agent whose new grant did not take goes back to its earlier one: at
 * once when the operation went through but signing still fails, or on the second day the operation itself failed.
 */
export async function setUpPaying(
  env: Pick<NonNullable<ReturnType<typeof agentEnv>>, "store" | "secret" | "sponsor" | "bundlerUrl">,
  agent: AgentRecord,
  io: { canSign?: (a: AgentRecord) => Promise<boolean | null>; send?: (a: AgentRecord, calls: { to: Address; data: Hex }[]) => Promise<unknown>; today?: string } = {}
): Promise<boolean> {
  if (!agent.sessionSigns) return false;
  // null when the chain could not be asked: nothing is undone on a guess.
  const canSign = () => (io.canSign ?? ((a: AgentRecord) => walletCanSign(a, env.secret)))(agent).catch(() => null);
  const send = io.send ?? (async (a: AgentRecord, calls: { to: Address; data: Hex }[]) => (await agentSender(a, env.secret, env.sponsor, env.bundlerUrl)).send(calls));
  const done = async () => {
    if (agent.prevSession) await changeGrant(env, agent, (a) => void delete a.prevSession);
    return true;
  };
  const before = await canSign();
  if (before) return done();
  if (before === null) return false;
  const day = io.today ?? new Date().toISOString().slice(0, 10);
  if (!(await env.store.lock(`pay-setup:${agent.id}:${day}`, 86_400))) return false;
  let sent = true;
  try {
    await send(agent, [{ to: USDG, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [STOA_ROUTER, 0n] }) }]);
  } catch {
    sent = false;
  }
  const after = sent ? await canSign() : false;
  if (after) return done();
  if (after === null) return false;
  if (!agent.prevSession) {
    // A grant from creation that cannot sign once on chain: pay through Nomad, and say so.
    if (sent) {
      await changeGrant(env, agent, (a) => void delete a.sessionSigns);
      await env.store.addMove(agent.id, { at: Date.now(), text: "Its wallet could not sign payments, so Paid help is paid by Nomad from your credits." });
    }
    return false;
  }
  const fails = (agent.prevSession.fails ?? 0) + 1;
  if (sent || fails >= 2) {
    await changeGrant(env, agent, rollBack);
    await env.store.addMove(agent.id, { at: Date.now(), text: "Could not set up paying from its own wallet, so it keeps its earlier key. Paid help is paid by Nomad from your credits. Try again from its page." });
  } else await changeGrant(env, agent, (a) => void (a.prevSession && (a.prevSession.fails = fails)));
  return false;
}

/**
 * The creator's new grant for an existing agent, adding signing: checked to be a grant that signs, for the runner's
 * key, with a fresh deadline. It replaces the agent's grant now (the runner's next operation installs it), and the
 * old one is kept to go back to if that operation fails.
 */
export function applyPayGrant(a: AgentRecord, b: { deferredAction?: unknown; sessionEntityId?: unknown; sessionDeadline?: unknown }, now = Date.now()): AgentRecord {
  const da = typeof b.deferredAction === "string" && /^0x[0-9a-fA-F]{200,12000}$/.test(b.deferredAction) ? (b.deferredAction as Hex) : null;
  const entity = Number(b.sessionEntityId);
  const deadline = Number(b.sessionDeadline);
  const nowS = Math.floor(now / 1000);
  if (!da || !Number.isInteger(entity) || entity < 1 || entity > 1000) throw new AgentApiError(400, "The new grant is not valid.");
  if (!(deadline > nowS && deadline <= nowS + (SESSION_DAYS + 1) * 86_400)) throw new AgentApiError(400, "The new grant has the wrong deadline.");
  if (!grantSigns(da, entity)) throw new AgentApiError(400, "That grant does not let the key sign for the wallet.");
  if (!da.toLowerCase().includes(a.sessionAddress.slice(2).toLowerCase())) throw new AgentApiError(400, "That grant is not for Nomad's runner key.");
  // A new grant must add something its current one lacks: signing, Longbow, the ERC-8004 registry, Tokyo's board or Pons' fee escrow.
  const adds =
    (!grantUsesLongbow(a.deferredAction) && grantUsesLongbow(da)) ||
    (!grantUsesRegistry(a.deferredAction) && grantUsesRegistry(da)) ||
    (!grantUsesTokyo(a.deferredAction) && grantUsesTokyo(da)) ||
    (!grantUsesPons(a.deferredAction) && grantUsesPons(da));
  if (a.sessionSigns && !a.prevSession && !adds) throw new AgentApiError(409, "This agent already pays from its own wallet.");
  return {
    ...a,
    prevSession: a.prevSession ?? { deferredAction: a.deferredAction, entityId: a.sessionEntityId, deadline: a.sessionDeadline, ...(a.sessionSigns ? { signs: true } : {}) },
    deferredAction: da,
    sessionEntityId: entity,
    sessionDeadline: deadline,
    sessionSigns: true
  };
}

/** One Longbow market as its MCP server describes it (get_market), or null. Every field is checked on chain before use. */
export async function longbowMarket(symbol: string, call: (name: string, args: Record<string, unknown>) => Promise<string> = (n, a) => longbowClient().call(n, a)): Promise<LongbowMarket | null> {
  if (!/^[A-Za-z0-9.]{1,12}$/.test(symbol)) return null;
  const text = await call("get_market", { symbol });
  try {
    const v = JSON.parse(text) as LongbowMarket | { market?: LongbowMarket };
    const m = v && typeof v === "object" && "market" in v && v.market && typeof v.market === "object" ? v.market : (v as LongbowMarket);
    return m && typeof m === "object" && typeof m.marketId === "string" ? m : null;
  } catch {
    return null;
  }
}

/**
 * Registers an agent's ERC-8004 identity from its own wallet, pointing at the file Nomad serves for it, and reads the
 * id it got from the registry's Registered event (minted to that wallet, nobody else).
 */
export async function registerPassport(
  agent: AgentRecord,
  send: (calls: { to: Address; data: Hex; value?: bigint }[]) => Promise<Hex>,
  receipt: (hash: Hex) => Promise<{ status: string; logs: readonly { address: string; data: Hex; topics: readonly Hex[] }[] }>
): Promise<{ id: string; tx: Hex }> {
  const tx = await send([{ to: IDENTITY_REGISTRY, data: encodeFunctionData({ abi: IDENTITY_ABI, functionName: "register", args: [passportUrl(agent.id)] }) }]);
  const r = await receipt(tx);
  if (r.status !== "success") throw new Error("the registration did not go through");
  for (const l of r.logs) {
    if (l.address.toLowerCase() !== IDENTITY_REGISTRY.toLowerCase()) continue;
    try {
      const ev = decodeEventLog({ abi: IDENTITY_ABI, data: l.data, topics: l.topics as [Hex, ...Hex[]] });
      if (ev.eventName === "Registered" && ev.args.owner.toLowerCase() === agent.account.toLowerCase()) return { id: ev.args.agentId.toString(), tx };
    } catch {
      /* another event */
    }
  }
  throw new Error("the registry did not record an id for its wallet");
}
