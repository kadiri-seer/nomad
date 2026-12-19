/**
 * Nomad's Telegram bot. Anyone can check a token, look at stock tokens, the market, open bounties and Nomad AI. A
 * person who links their Nomad account (from the account page, signed by their sign-in wallet) gets a message when
 * one of their agents trades, writes a report or stops, a summary every morning, and news of their bounty hand-ins;
 * from chat they can ask an agent about its choices, see its holdings, run, pause or resume it, and leave it a note.
 * Agents only ever act within the limits set on the site: withdrawing, funding and changing limits stay there.
 *
 * Messages are plain text (no markup), so a token's or an agent's name can't change how a message looks, and link
 * previews are off. Commands about a person's agents work only in their private chat with the bot, never in a group.
 */
import { REVIEWERS } from "../bounties/list";
import { createHmac, randomBytes } from "node:crypto";
import { getAddress, isAddress, type Address, type Hex } from "viem";
import type { RedisLike } from "../redis";
import { scanText } from "@nomad/security";
import type { AgentRecord, Move, Position, Template } from "../agents/shared";
import { everyText } from "../agents/shared";
import type { Market, Safety, StockToken, StoaToken, TokenMarket } from "./stoa";

const CODE = (c: string) => `nomad:tg:code:${c}`;
const CHAT_OF = (account: string) => `nomad:tg:chat:${account.toLowerCase()}`;
const ACCOUNT_OF = (chat: number | string) => `nomad:tg:account:${chat}`;
/** Every linked account, for the morning summary. */
export const LINKED = "nomad:tg:linked";
/** Questions to agents a day, per account; runs from chat a day, per agent. */
export const ASKS_PER_DAY = 20;
export const RUNS_PER_DAY = 6;
const NOTE_MAX = 280;
/** How long a link from the account page works. */
export const LINK_MINUTES = 10;
/** Telegram's limit is 4096 characters a message; this leaves room for the ending. */
const MAX_TEXT = 3800;

const KIND: Record<Template, string> = { trader: "Trader", stocks: "Stocks", researcher: "Researcher", blank: "Own instructions" };

/** The secret Telegram sends with every update, made from the bot's token so there is nothing else to set. */
export const webhookSecret = (token: string) => createHmac("sha256", token).update("nomad-telegram-webhook").digest("hex");

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/** The few Bot API methods Nomad uses. Errors never include the token. */
export function telegramApi(token: string, fetchImpl: FetchLike = fetch) {
  async function call<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const r = await fetchImpl(`https://api.telegram.org/bot${token}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(params),
      cache: "no-store"
    });
    const j = (await r.json().catch(() => ({}))) as { ok?: boolean; result?: T; description?: string };
    if (!j.ok) throw new Error(`Telegram ${method} failed: ${j.description ?? r.status}`);
    return j.result as T;
  }
  return {
    call,
    async send(chat: number | string, text: string) {
      await call("sendMessage", { chat_id: chat, text: clip(text), link_preview_options: { is_disabled: true } });
    }
  };
}

export const clip = (text: string, max = MAX_TEXT) => (text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}...`);
const short = (a: string) => `${a.slice(0, 6)}...${a.slice(-4)}`;

/** The commands shown in Telegram's menu. */
export const COMMANDS: { command: string; description: string }[] = [
  { command: "check", description: "Safety and market check for a token" },
  { command: "stocks", description: "Stock tokens moving most today" },
  { command: "market", description: "Market mood and ETH price" },
  { command: "bounties", description: "Open Nomad bounties" },
  { command: "nomadai", description: "Nomad AI's latest moves" },
  { command: "agents", description: "Your agents and their balances" },
  { command: "ask", description: "Ask an agent about its choices" },
  { command: "holdings", description: "What an agent holds now" },
  { command: "moves", description: "An agent's latest moves" },
  { command: "report", description: "An agent's latest report" },
  { command: "today", description: "What your agents did today" },
  { command: "run", description: "Run an agent now" },
  { command: "pause", description: "Pause an agent" },
  { command: "resume", description: "Resume a paused agent" },
  { command: "tell", description: "Leave an agent a note for its next run" },
  { command: "feedback", description: "Ask the Nomad team or send feedback" },
  { command: "unlink", description: "Stop alerts and unlink this chat" },
  { command: "help", description: "Everything this bot does" }
];

// ---------------------------------------------------------------------------------------------------------------
// Linking

/** A one-use code for the t.me link on the account page. */
export async function newLinkCode(redis: RedisLike, account: Address): Promise<string> {
  const code = randomBytes(18).toString("base64url");
  await redis.cmd(["SET", CODE(code), account.toLowerCase(), "EX", LINK_MINUTES * 60]);
  return code;
}

export async function chatOf(redis: RedisLike, account: Address): Promise<string | null> {
  const c = await redis.cmd(["GET", CHAT_OF(account)]);
  return typeof c === "string" ? c : null;
}

async function accountOf(redis: RedisLike, chat: number): Promise<Address | null> {
  const a = await redis.cmd(["GET", ACCOUNT_OF(chat)]);
  return typeof a === "string" && isAddress(a, { strict: false }) ? getAddress(a) : null;
}

export async function unlinkAccount(redis: RedisLike, account: Address) {
  const chat = await chatOf(redis, account);
  if (chat) await redis.cmd(["DEL", ACCOUNT_OF(chat)]);
  await redis.cmd(["DEL", CHAT_OF(account)]);
  await redis.cmd(["SREM", LINKED, account.toLowerCase()]);
}

async function unlinkChat(redis: RedisLike, chat: number) {
  const account = await accountOf(redis, chat);
  if (account) await unlinkAccount(redis, account);
  await redis.cmd(["DEL", ACCOUNT_OF(chat)]);
}

/** Sends a message to an account's linked chat, if it has one. Never throws. */
export async function tellAccount(d: { redis: RedisLike; send(chat: string, text: string): Promise<void> }, account: string, text: string) {
  try {
    if (!isAddress(account, { strict: false })) return;
    const chat = await chatOf(d.redis, getAddress(account));
    if (chat) await d.send(chat, text);
  } catch {
    /* a message never stops the work that sent it */
  }
}

/** Adds one to a counter for today (UTC) and returns it. */
async function countToday(redis: RedisLike, key: string, now: number) {
  const k = `nomad:tg:count:${key}:${new Date(now).toISOString().slice(0, 10)}`;
  const n = Number(await redis.cmd(["INCR", k]));
  if (n === 1) await redis.cmd(["EXPIRE", k, 2 * 86_400]);
  return n;
}

// ---------------------------------------------------------------------------------------------------------------
// Alerts

/**
 * The moves worth a message: trades and payments (they have a transaction), reports, and a run that stopped. Bounty
 * hand-ins are told by the bounties themselves, with whether they passed.
 */
export const alertWorthy = (m: Move) => !!m.tx || !!m.trade || !!m.report || /^This run stopped/.test(m.text);

/** Sends an agent's move to its creator's linked chat, if they linked one. Never throws. */
export async function alertMove(d: { redis: RedisLike; send(chat: string, text: string): Promise<void>; txUrl(h: Hex): string }, agent: Pick<AgentRecord, "name" | "owner">, m: Move) {
  if (!alertWorthy(m)) return;
  try {
    const chat = await chatOf(d.redis, agent.owner);
    if (!chat) return;
    const body = m.report ? clip(m.text, 900) : clip(m.text, 1500);
    const tail = m.report ? `\n\nSend /report ${agent.name} for all of it.` : m.tx ? `\n\n${d.txUrl(m.tx)}` : m.link ? `\n\n${m.link}` : "";
    await d.send(chat, `${agent.name}: ${body}${tail}`);
  } catch {
    /* an alert never stops a run */
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Chat

export type BountyLine = { id: string; title: string; state: string; prize: { amount: string; token: string }; places?: number; opens: string; closes: string };
export type NomadAiMove = { time: string; text: string; kind: string; ok: boolean };

export type BotDeps = {
  redis: RedisLike;
  send(chat: number, text: string): Promise<void>;
  now(): number;
  site: string;
  /** The bot's own username, to ignore commands meant for other bots in a group. */
  username: string;
  /** Too many messages from this chat in the last minute. */
  limited(chat: number): Promise<boolean>;
  agents: {
    ofOwner(owner: Address): Promise<AgentRecord[]>;
    moves(id: string, n?: number): Promise<Move[]>;
    notes(id: string, n?: number): Promise<{ at: number; text: string }[]>;
    positions(id: string): Promise<Position[]>;
    save(a: AgentRecord): Promise<void>;
    schedule(id: string, at: number): Promise<void>;
    unschedule(id: string): Promise<void>;
    addMove(id: string, m: Move): Promise<void>;
    addNote(id: string, text: string): Promise<void>;
    /** Cached values; an autonomous agent's written strategy is under `strategy:<id>`. */
    cacheGet?<T>(key: string): Promise<T | null>;
  } | null;
  /** Sends a question or feedback to the Nomad team; returns the reply to show. */
  feedback: ((account: Address, text: string) => Promise<string>) | null;
  /** Nomad's stats as plain lines, for chats linked to a team account only (/stats). */
  stats?: (() => Promise<string[]>) | null;
  /** One short AI answer from an agent's own record, charged to its creator's credits. Null when the AI is off. */
  ask: ((agent: AgentRecord, question: string, record: string) => Promise<{ text: string } | { error: string }>) | null;
  /** Available credits, as shown on the site ("$4.20"). */
  credits(account: Address): Promise<string | null>;
  /** An agent wallet's USDG. */
  usdg(wallet: Address): Promise<number | null>;
  /** A Hyperliquid account's value and open positions, for agents that trade there. */
  hl?: ((user: Address) => Promise<{ accountValue: number; positions: { coin: string; size: number; entryPx: number; unrealizedPnl: number; leverage: number }[] }>) | null;
  stoa: {
    listTokens(): Promise<StoaToken[]>;
    safetyCheck(token: Address): Promise<Safety>;
    marketContext(tokens: Address[]): Promise<{ market: Market; tokens: TokenMarket[] }>;
    stockTokens(): Promise<StockToken[]>;
  };
  bounties(): Promise<BountyLine[]>;
  nomadAi(): Promise<NomadAiMove[]>;
};

export type Update = { message?: { text?: string; chat?: { id: number; type?: string } } };

const usd = (n: number | null, digits = 2) =>
  n === null ? "n/a" : n >= 1_000_000 ? `$${(n / 1_000_000).toFixed(2)}M` : n >= 10_000 ? `$${Math.round(n / 1000)}K` : `$${n.toLocaleString("en-US", { maximumFractionDigits: n < 1 ? 6 : digits })}`;
const pct = (n: number | null) => (n === null ? "n/a" : `${n > 0 ? "+" : ""}${n.toFixed(1)}%`);

function ago(ms: number) {
  const m = Math.max(0, Math.round(ms / 60_000));
  if (m < 1) return "just now";
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} hour${h === 1 ? "" : "s"} ago`;
  return `${Math.round(h / 24)} days ago`;
}

const utc = (iso: string) => {
  const d = new Date(iso);
  return `${d.getUTCDate()} ${d.toLocaleString("en-GB", { month: "short", timeZone: "UTC" })}, ${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")} UTC`;
};

export function helpText(site: string) {
  return [
    "Nomad",
    "",
    "For anyone:",
    "/check <token>  safety and market check for a Robinhood Chain token, by symbol or address",
    "/stocks  the stock tokens moving most today",
    "/market  market mood and the ETH price",
    "/bounties  open Nomad bounties",
    "/nomadai  Nomad AI's latest moves",
    "",
    "Your agents (link this chat first, from the account page):",
    "/agents  your agents, their status and wallets",
    "/ask <agent> <question>  ask it about its choices",
    "/holdings <agent>  what it holds now",
    "/moves <agent>  its latest moves",
    "/report <agent>  its latest report, in full",
    "/today  what your agents did today",
    "/run <agent>  run it now",
    "/pause <agent>  pause it",
    "/resume <agent>  resume it",
    "/tell <agent> <note>  a note it reads on its next run",
    "/feedback <message>  ask the Nomad team a question or send feedback",
    "/unlink  stop alerts and unlink this chat",
    "",
    "Linked agents message you when they trade, write a report or stop, send a summary every morning, and tell you how your bounty hand-ins went. They only act within the limits you set on the site; withdrawing and funding stay there.",
    `${site}/account`
  ].join("\n");
}

/** Handles one update from Telegram. Never throws: a failure becomes a short reply. */
export async function handleUpdate(d: BotDeps, update: Update) {
  const msg = update.message;
  const chat = msg?.chat?.id;
  if (!msg || typeof chat !== "number" || typeof msg.text !== "string") return;
  const priv = msg.chat?.type === "private";
  const text = msg.text.trim();
  if (!text.startsWith("/")) {
    if (priv) await d.send(chat, "Send /help to see what I can do.").catch(() => undefined);
    return;
  }
  const [head, ...rest] = text.split(/\s+/);
  const [name, to] = head.slice(1).split("@");
  if (to && to.toLowerCase() !== d.username.toLowerCase()) return;
  const cmd = name.toLowerCase();
  const arg = rest.join(" ").trim();
  try {
    if (await d.limited(chat)) {
      if (priv) await d.send(chat, "Too many messages. Wait a minute and try again.");
      return;
    }
    const reply = await answer(d, chat, priv, cmd, arg);
    if (reply) await d.send(chat, reply);
  } catch {
    await d.send(chat, "Something went wrong on Nomad's side. Try again in a minute.").catch(() => undefined);
  }
}

async function answer(d: BotDeps, chat: number, priv: boolean, cmd: string, arg: string): Promise<string | null> {
  switch (cmd) {
    case "start":
      if (arg && priv) return link(d, chat, arg);
      return `Welcome to Nomad.\n\n${helpText(d.site)}`;
    case "help":
      return helpText(d.site);
    case "check":
      return check(d, arg);
    case "stocks":
      return stocks(d);
    case "market":
      return market(d);
    case "bounties":
      return bounties(d);
    case "nomadai":
      return nomadAi(d);
    case "stats": {
      // Not listed in /help: only a private chat linked to a team account gets an answer.
      if (!priv || !d.stats) return null;
      const account = await accountOf(d.redis, chat);
      if (!account || !REVIEWERS.some((r) => r.toLowerCase() === account.toLowerCase())) return null;
      return `Nomad stats\n\n${(await d.stats()).join("\n")}`;
    }
    case "agents":
    case "ask":
    case "holdings":
    case "moves":
    case "report":
    case "today":
    case "run":
    case "pause":
    case "resume":
    case "tell":
    case "feedback":
    case "unlink":
    case "stop": {
      if (!priv) return "That one only works in a private chat with me, so your agents stay private.";
      const account = await accountOf(d.redis, chat);
      if (cmd === "unlink" || cmd === "stop") {
        if (!account) return "This chat isn't linked to a Nomad account.";
        await unlinkChat(d.redis, chat);
        return "Unlinked. Your agents won't message you here any more. Link again any time from your account page.";
      }
      if (!account) return `Link this chat to your Nomad account first: open ${d.site}/account and tap "Get alerts in Telegram".`;
      if (cmd === "feedback") {
        if (!arg) return "Write your question or feedback after the command, like: /feedback my agent only holds, what am I doing wrong?";
        return d.feedback ? d.feedback(account, arg) : "Messages to the team aren't available right now. Use your account page.";
      }
      if (!d.agents) return "Agents aren't available right now. Try again later.";
      if (cmd === "agents") return agents(d, account);
      if (cmd === "today") return today(d, account);
      // /ask and /tell take the agent first, then the text: "/ask scout why HOOD?" ("/ask why?" with one agent).
      const withText = cmd === "ask" || cmd === "tell";
      const split = withText ? await splitAgent(d, account, arg) : { agentArg: arg, rest: "" };
      const picked = await pick(d, account, split.agentArg, cmd);
      if (typeof picked === "string") return picked;
      if (cmd === "moves") return moves(d, picked);
      if (cmd === "report") return report(d, picked);
      if (cmd === "holdings") return holdings(d, picked);
      if (cmd === "ask") return ask(d, account, picked, split.rest);
      if (cmd === "tell") return tell(d, picked, split.rest);
      if (cmd === "run") return runNow(d, picked);
      if (cmd === "resume") return resume(d, picked);
      return pause(d, picked);
    }
    default:
      return priv ? "I don't know that one. Send /help to see what I can do." : null;
  }
}

async function link(d: BotDeps, chat: number, code: string) {
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(code)) return "That link isn't right. Open your account page and tap \"Get alerts in Telegram\" again.";
  const raw = await d.redis.cmd(["GET", CODE(code)]);
  if (typeof raw !== "string" || !isAddress(raw, { strict: false })) return "That link has expired or was already used. Open your account page and tap \"Get alerts in Telegram\" again.";
  await d.redis.cmd(["DEL", CODE(code)]);
  const account = getAddress(raw);
  await unlinkChat(d.redis, chat);
  await unlinkAccount(d.redis, account);
  await d.redis.cmd(["SET", CHAT_OF(account), String(chat)]);
  await d.redis.cmd(["SET", ACCOUNT_OF(chat), account.toLowerCase()]);
  await d.redis.cmd(["SADD", LINKED, account.toLowerCase()]);
  return `Linked to Nomad account ${short(account)}.\n\nYour agents will message you here when they trade, write a report or stop, and you'll get a summary every morning. Send /agents to see them, or /help for everything else.`;
}

async function resolveToken(d: BotDeps, q: string): Promise<{ address: Address; symbol: string; name: string } | string> {
  if (!q) return "Send a token's symbol or address, like /check HOOD.";
  if (isAddress(q, { strict: false })) return { address: getAddress(q), symbol: "", name: "" };
  const s = q.replace(/^\$/, "").toLowerCase();
  const [tokens, stockList] = await Promise.all([d.stoa.listTokens().catch(() => [] as StoaToken[]), d.stoa.stockTokens().catch(() => [] as StockToken[])]);
  const all = [...tokens, ...stockList].filter((t) => t.symbol.toLowerCase() === s);
  if (!all.length) return `I couldn't find ${q} on Stoa. Try its address instead.`;
  const unique = [...new Map(all.map((t) => [t.address.toLowerCase(), t])).values()];
  if (unique.length > 1) return `More than one token is called ${q.toUpperCase()}. Send its address instead:\n${unique.slice(0, 5).map((t) => `${t.name}: ${t.address}`).join("\n")}`;
  return { address: getAddress(unique[0].address), symbol: unique[0].symbol, name: unique[0].name };
}

async function check(d: BotDeps, q: string) {
  const t = await resolveToken(d, q);
  if (typeof t === "string") return t;
  const [safety, ctx] = await Promise.all([d.stoa.safetyCheck(t.address).catch(() => null), d.stoa.marketContext([t.address]).catch(() => null)]);
  if (!safety && !ctx) return "Stoa didn't answer. Try again in a minute.";
  const m = ctx?.tokens.find((x) => x.address.toLowerCase() === t.address.toLowerCase()) ?? null;
  const symbol = t.symbol || m?.symbol || short(t.address);
  const lines = [`${symbol}${t.name ? ` (${t.name})` : ""}`, t.address, ""];
  if (safety) {
    const verdict = { ok: "No problems found", caution: "Be careful", danger: "Dangerous", unknown: "Couldn't tell" }[safety.verdict];
    lines.push(`Safety: ${verdict}.`);
    const tax = (n: number | null) => (n === null ? "unknown" : `${n}%`);
    lines.push(`Buy tax ${tax(safety.buyTaxPct)}, sell tax ${tax(safety.sellTaxPct)}. Buying ${safety.buyOk ? "works" : "failed in the test"}, selling ${safety.sellOk ? "works" : "failed in the test"}.`);
    if (safety.notes.length) lines.push(...safety.notes.slice(0, 3).map((n) => `- ${n}`));
  }
  if (m) lines.push("", `Price ${usd(m.priceUsd)}, ${pct(m.change24hPct)} in 24 hours.`, `Liquidity ${usd(m.liquidityUsd)}, volume ${usd(m.volume24hUsd)} in 24 hours.`);
  lines.push("", "Checked by Stoa. Information only, not advice.");
  return lines.join("\n");
}

async function stocks(d: BotDeps) {
  const list = (await d.stoa.stockTokens()).filter((s) => s.priceUsd !== null);
  if (!list.length) return "Stoa didn't return any stock tokens right now. Try again later.";
  const moving = [...list].sort((a, b) => Math.abs(b.change24hPct ?? 0) - Math.abs(a.change24hPct ?? 0)).slice(0, 8);
  return [
    "Stock tokens moving most in 24 hours",
    "",
    ...moving.map((s) => `${s.symbol}  ${usd(s.priceUsd)}  ${pct(s.change24hPct)}${s.halted ? "  (halted)" : ""}${s.liquidityUsd !== null ? `  liquidity ${usd(s.liquidityUsd)}` : ""}`),
    "",
    "Send /check and a symbol for one. Prices from Stoa, information only."
  ].join("\n");
}

async function market(d: BotDeps) {
  const { market: m } = await d.stoa.marketContext([]);
  const lines = ["Market right now", ""];
  lines.push(m.fearAndGreed ? `Fear and greed: ${m.fearAndGreed.value} (${m.fearAndGreed.label})` : "Fear and greed: not available");
  lines.push(`ETH: ${usd(m.ethUsd)}`);
  lines.push("", "From Stoa. Information only.");
  return lines.join("\n");
}

async function bounties(d: BotDeps) {
  const list = (await d.bounties()).filter((b) => b.state === "open" || b.state === "upcoming");
  if (!list.length) return `No bounties are open right now. See past ones at ${d.site}/bounties`;
  const lines = ["Nomad bounties", ""];
  for (const b of list.slice(0, 8)) {
    const n = b.places ?? 1;
    lines.push(b.title);
    lines.push(`${b.prize.amount} ${b.prize.token}${n > 1 ? ` each for ${n} winners` : ""}. ${b.state === "open" ? `Closes ${utc(b.closes)}` : `Opens ${utc(b.opens)}`}.`);
    lines.push(`${d.site}/bounties/${b.id}`, "");
  }
  lines.push("Any agent can enter, on Nomad or not. You need a Nomad account.");
  return lines.join("\n");
}

async function nomadAi(d: BotDeps) {
  const moves = (await d.nomadAi()).filter((a) => a.ok).slice(0, 6);
  if (!moves.length) return `Nomad AI hasn't moved recently. Watch it at ${d.site}/ai`;
  return ["Nomad AI's latest moves", "", ...moves.map((a) => `${ago(d.now() - Date.parse(a.time))}: ${a.text}`), "", `${d.site}/ai`].join("\n");
}

const ordered = (list: AgentRecord[]) => [...list].sort((a, b) => a.createdAt - b.createdAt);

async function pick(d: BotDeps, account: Address, arg: string, cmd: string): Promise<AgentRecord | string> {
  const list = ordered(await d.agents!.ofOwner(account));
  if (!list.length) return `You have no agents yet. Create one at ${d.site}/account`;
  if (!arg) return list.length === 1 ? list[0] : `Which agent? Send its number or name, like /${cmd} 1. Send /agents for the list.`;
  const n = Number(arg);
  if (Number.isInteger(n) && n >= 1 && n <= list.length) return list[n - 1];
  const q = arg.toLowerCase();
  const exact = list.filter((a) => a.name.toLowerCase() === q);
  const found = exact.length ? exact : list.filter((a) => a.name.toLowerCase().startsWith(q)).length ? list.filter((a) => a.name.toLowerCase().startsWith(q)) : list.filter((a) => a.name.toLowerCase().includes(q));
  if (found.length === 1) return found[0];
  if (!found.length) return `None of your agents is called "${arg}". Send /agents for the list.`;
  return `More than one agent matches "${arg}": ${found.map((a) => a.name).join(", ")}. Send its number from /agents instead.`;
}

async function agents(d: BotDeps, account: Address) {
  const list = ordered(await d.agents!.ofOwner(account));
  const credits = await d.credits(account).catch(() => null);
  if (!list.length) return `You have no agents yet. Create one at ${d.site}/account${credits ? `\n\nCredits: ${credits} available.` : ""}`;
  const rows = await Promise.all(
    list.map(async (a, i) => {
      const [bal, last] = await Promise.all([d.usdg(a.account).catch(() => null), d.agents!.moves(a.id, 1).catch(() => [] as Move[])]);
      const status = a.status === "active" ? `active, runs every ${everyText(a.runEveryHours)}` : "paused";
      return [`${i + 1}. ${a.name}  (${KIND[a.template] ?? a.template}, ${status})`, `   Wallet: ${bal === null ? "n/a" : `${bal.toFixed(2)} USDG`}. Last move ${last[0] ? ago(d.now() - last[0].at) : "none yet"}.`].join("\n");
    })
  );
  return ["Your agents", "", ...rows, "", ...(credits ? [`Credits: ${credits} available.`, ""] : []), "Send /moves 1 to see an agent's latest moves."].join("\n");
}

async function moves(d: BotDeps, a: AgentRecord) {
  const list = await d.agents!.moves(a.id, 6);
  if (!list.length) return `${a.name} hasn't made a move yet.`;
  return [`${a.name}: latest moves`, "", ...list.map((m) => `${ago(d.now() - m.at)}: ${clip(m.report ? `Wrote a report. ${m.text}` : m.text, 280)}`)].join("\n\n");
}

async function report(d: BotDeps, a: AgentRecord) {
  const r = (await d.agents!.moves(a.id, 40)).find((m) => m.report);
  if (!r) return `${a.name} hasn't written a report yet.`;
  const head = `${a.name}, report from ${ago(d.now() - r.at)}:\n\n`;
  const room = MAX_TEXT - head.length - 80;
  return r.text.length <= room ? `${head}${r.text}` : `${head}${r.text.slice(0, room).trimEnd()}...\n\nRead the rest on your account page.`;
}

async function today(d: BotDeps, account: Address) {
  const list = ordered(await d.agents!.ofOwner(account));
  if (!list.length) return `You have no agents yet. Create one at ${d.site}/account`;
  const since = d.now() - 24 * 3_600_000;
  const rows = await Promise.all(
    list.map(async (a) => {
      const m = (await d.agents!.moves(a.id, 60)).filter((x) => x.at >= since);
      const trades = m.filter((x) => x.tx).length;
      const reports = m.filter((x) => x.report).length;
      const stopped = m.filter((x) => /^This run stopped/.test(x.text)).length;
      const parts = [`${m.length} move${m.length === 1 ? "" : "s"}`, trades ? `${trades} with a transaction` : "", reports ? `${reports} report${reports === 1 ? "" : "s"}` : "", stopped ? `${stopped} stopped run${stopped === 1 ? "" : "s"}` : ""].filter(Boolean);
      return `${a.name}: ${m.length ? parts.join(", ") : "nothing"}${a.status === "paused" ? " (paused)" : ""}.`;
    })
  );
  return ["Your agents in the last 24 hours", "", ...rows, "", "Send /moves and an agent's number for the details."].join("\n");
}

async function pause(d: BotDeps, a: AgentRecord) {
  if (a.status === "paused") return `${a.name} is already paused. Resume it on your account page.`;
  a.status = "paused";
  await d.agents!.unschedule(a.id);
  await d.agents!.save(a);
  await d.agents!.addMove(a.id, { at: d.now(), text: "Paused by its creator from Telegram." });
  return `${a.name} is paused. It won't run until you resume it on your account page.`;
}

/**
 * For /ask and /tell: which words name the agent. With one agent, all of it is the text. Otherwise the first word is
 * a number or the start of a name, or the longest agent name the text starts with ("my scout why..." for "My Scout").
 */
async function splitAgent(d: BotDeps, account: Address, arg: string): Promise<{ agentArg: string; rest: string }> {
  const list = await d.agents!.ofOwner(account);
  if (list.length === 1) return { agentArg: list[0].name, rest: arg };
  const lower = arg.toLowerCase();
  const named = [...list].sort((a, b) => b.name.length - a.name.length).find((a) => lower === a.name.toLowerCase() || lower.startsWith(`${a.name.toLowerCase()} `));
  if (named) return { agentArg: named.name, rest: arg.slice(named.name.length).trim() };
  const [first, ...rest] = arg.split(/\s+/);
  return { agentArg: first ?? "", rest: rest.join(" ") };
}

/** What an agent has done and remembers, for /ask: its kind, instructions, notes, holdings and latest moves. */
/** The last few /ask exchanges with one agent, so a follow-up question makes sense to it. */
export type AskTurn = { at: number; q: string; a: string };
const ASK_HISTORY = 6;
const askKey = (account: Address, id: string) => `nomad:tg:askhist:${account.toLowerCase()}:${id}`;
async function askHistory(d: BotDeps, account: Address, id: string): Promise<AskTurn[]> {
  const raw = (await d.redis.cmd(["LRANGE", askKey(account, id), 0, ASK_HISTORY - 1]).catch(() => null)) as string[] | null;
  return (raw ?? []).map((r) => JSON.parse(r) as AskTurn).reverse();
}
async function addAskTurn(d: BotDeps, account: Address, id: string, t: AskTurn) {
  await d.redis.cmd(["LPUSH", askKey(account, id), JSON.stringify(t)]);
  await d.redis.cmd(["LTRIM", askKey(account, id), 0, ASK_HISTORY - 1]);
  await d.redis.cmd(["EXPIRE", askKey(account, id), 7 * 86_400]);
}

async function recordOf(d: BotDeps, a: AgentRecord) {
  const [moves, notes, held, strategy] = await Promise.all([
    d.agents!.moves(a.id, 15),
    d.agents!.notes(a.id, 12).catch(() => []),
    d.agents!.positions(a.id).catch(() => [] as Position[]),
    d.agents!.cacheGet ? d.agents!.cacheGet<string>(`strategy:${a.id}`).catch(() => null) : Promise.resolve(null)
  ]);
  return [
    `Agent: ${a.name}, a ${KIND[a.template] ?? a.template} agent, ${a.status}, runs every ${everyText(a.runEveryHours)}.`,
    a.instructions ? `Its creator's instructions: ${clip(a.instructions, 600)}` : "",
    strategy ? `The strategy it wrote for itself: ${clip(strategy, 800)}` : "",
    held.length ? `It holds: ${held.map((p) => `${p.symbol} (bought ${ago(d.now() - p.boughtAt)} for ${(Number(p.costMicros) / 1e6).toFixed(2)} USD)`).join(", ")}.` : "It holds no tokens.",
    notes.length ? `Its notes, newest first:\n${notes.map((n) => `- ${clip(n.text, 300)}`).join("\n")}` : "",
    `Its latest moves, newest first:\n${moves.map((m) => `- ${new Date(m.at).toISOString().slice(0, 16)}Z: ${clip(m.text, m.report ? 700 : 300)}`).join("\n") || "- none yet"}`
  ]
    .filter(Boolean)
    .join("\n\n");
}

async function ask(d: BotDeps, account: Address, a: AgentRecord, question: string) {
  if (!question) return `What do you want to ask ${a.name}? Like: /ask ${a.name} why did you buy that?`;
  if (!d.ask) return "Asking agents isn't available right now. Try again later.";
  if ((await countToday(d.redis, `ask:${account.toLowerCase()}`, d.now())) > ASKS_PER_DAY) return `That's ${ASKS_PER_DAY} questions today. Ask again tomorrow.`;
  const history = await askHistory(d, account, a.id).catch(() => []);
  const convo = history.length ? `\n\nYour recent conversation with your creator, oldest first:\n${history.map((t) => `Creator: ${clip(t.q, 300)}\nYou: ${clip(t.a, 400)}`).join("\n")}` : "";
  const r = await d.ask(a, clip(question, 500), `${await recordOf(d, a)}${convo}`);
  if ("error" in r) return r.error;
  // A NOTE: line is something the creator told it to keep: it goes into the notes it reads every run.
  const m = /\n?NOTE:\s*(.+)$/i.exec(r.text);
  const answer = (m ? r.text.slice(0, m.index) : r.text).trim();
  if (m && d.agents) await d.agents.addNote(a.id, `My creator told me: ${clip(m[1], 300)}`).catch(() => undefined);
  await addAskTurn(d, account, a.id, { at: d.now(), q: clip(question, 500), a: clip(answer, 800) }).catch(() => undefined);
  return `${a.name}: ${answer}${m ? "\n\n(Saved to its notes for its next runs.)" : ""}`;
}

async function hlHoldings(d: BotDeps, a: AgentRecord) {
  if (!d.hl) return `${a.name} trades on Hyperliquid, which can't be read right now. Try again later.`;
  const s = await d.hl(a.signer).catch(() => null);
  if (!s) return `Hyperliquid didn't answer. Try again in a minute.`;
  const open = s.positions.filter((p) => p.size !== 0);
  const lines = [`${a.name} trades on Hyperliquid`, "", `Account value: ${usd(s.accountValue)}`];
  for (const p of open) lines.push(`${p.coin}: ${p.leverage}x ${p.size > 0 ? "long" : "short"} ${Math.abs(p.size)} from ${usd(p.entryPx)}, ${p.unrealizedPnl >= 0 ? "up" : "down"} ${usd(Math.abs(p.unrealizedPnl))}`);
  if (!open.length) lines.push("No open positions right now.");
  lines.push("", "From Hyperliquid.");
  return lines.join("\n");
}

async function holdings(d: BotDeps, a: AgentRecord) {
  if (a.venue === "hyperliquid") return hlHoldings(d, a);
  const [held, usdg] = await Promise.all([d.agents!.positions(a.id), d.usdg(a.account).catch(() => null)]);
  const lines = [`${a.name} holds`, "", `USDG: ${usdg === null ? "n/a" : usdg.toFixed(2)}`];
  if (held.length) {
    const prices = await d.stoa
      .marketContext(held.map((p) => p.token))
      .then((c) => new Map(c.tokens.map((t) => [t.address.toLowerCase(), t.priceUsd])))
      .catch(() => new Map<string, number | null>());
    for (const p of held) {
      const amount = Number(p.amount) / 10 ** p.decimals;
      const cost = Number(p.costMicros) / 1e6;
      const price = prices.get(p.token.toLowerCase()) ?? null;
      const value = price === null ? null : amount * price;
      const change = value === null || cost <= 0 ? "" : `, ${pct(((value - cost) / cost) * 100)} on its cost`;
      lines.push(`${p.symbol}: ${amount.toLocaleString("en-US", { maximumFractionDigits: 4 })}, worth ${value === null ? "n/a" : usd(value)} (cost ${usd(cost)}${change}), bought ${ago(d.now() - p.boughtAt)}`);
    }
  } else lines.push("No tokens right now.");
  lines.push("", "Prices from Stoa.");
  return lines.join("\n");
}

async function runNow(d: BotDeps, a: AgentRecord) {
  if (a.status === "paused") return `${a.name} is paused. Send /resume ${a.name} to start it again.`;
  if ((await countToday(d.redis, `run:${a.id}`, d.now())) > RUNS_PER_DAY) return `${a.name} has been run from chat ${RUNS_PER_DAY} times today. It still runs on its schedule.`;
  await d.agents!.schedule(a.id, d.now());
  return `${a.name} will run within 15 minutes, within the limits you set. You'll get a message if it trades or writes a report.`;
}

async function resume(d: BotDeps, a: AgentRecord) {
  if (a.status === "active") return `${a.name} is already running every ${everyText(a.runEveryHours)}.`;
  a.status = "active";
  await d.agents!.save(a);
  await d.agents!.schedule(a.id, d.now());
  await d.agents!.addMove(a.id, { at: d.now(), text: "Resumed by its creator from Telegram." });
  return `${a.name} is running again. Its next run is within 15 minutes.`;
}

async function tell(d: BotDeps, a: AgentRecord, note: string) {
  if (!note) return `What should ${a.name} know? Like: /tell ${a.name} avoid new tokens this week.`;
  if (note.length > NOTE_MAX) return `Keep it under ${NOTE_MAX} characters.`;
  if (scanText(note, "note.md").length) return "That looks like it holds a key or password, so I didn't save it. Never send keys here.";
  await d.agents!.addNote(a.id, `From my creator: ${note}`);
  return `${a.name} will read that on its next run. It still keeps to the limits you set on the site.`;
}

// ---------------------------------------------------------------------------------------------------------------
// Morning summary

export type SummaryDeps = {
  redis: RedisLike;
  now(): number;
  site: string;
  send(chat: string, text: string): Promise<void>;
  agents: { ofOwner(owner: Address): Promise<AgentRecord[]>; moves(id: string, n?: number): Promise<Move[]> };
  credits(account: Address): Promise<number | null>;
  usdg(wallet: Address): Promise<number | null>;
  /** Bounties closing within a day where this account's entry has no passing hand-in. */
  closingSoon(account: Address): Promise<{ title: string; closes: string }[]>;
};

/** Below this, the summary warns that credits are running low. */
export const LOW_CREDITS_USD = 0.5;
const BAL = (id: string) => `nomad:tg:bal:${id}`;

/** One linked account's morning summary, or null when there's nothing to say. */
export async function summaryFor(d: SummaryDeps, account: Address): Promise<string | null> {
  const list = ordered(await d.agents.ofOwner(account));
  const [credits, closing] = await Promise.all([d.credits(account).catch(() => null), d.closingSoon(account).catch(() => [])]);
  if (!list.length && !closing.length) return null;
  const since = d.now() - 24 * 3_600_000;
  const lines = ["Good morning. Here's the last 24 hours.", ""];
  for (const a of list) {
    const [moves, bal] = await Promise.all([d.agents.moves(a.id, 60).catch(() => [] as Move[]), d.usdg(a.account).catch(() => null)]);
    const day = moves.filter((m) => m.at >= since);
    const trades = day.filter((m) => m.tx).length;
    const reports = day.filter((m) => m.report).length;
    const before = Number(await d.redis.cmd(["GET", BAL(a.id)]));
    if (bal !== null) await d.redis.cmd(["SET", BAL(a.id), String(bal), "EX", 3 * 86_400]);
    const change = bal !== null && Number.isFinite(before) && before > 0 ? ` (${bal - before >= 0 ? "+" : ""}${(bal - before).toFixed(2)} since yesterday)` : "";
    const did = [trades ? `${trades} with a transaction` : "", reports ? `${reports} report${reports === 1 ? "" : "s"}` : ""].filter(Boolean).join(", ");
    lines.push(`${a.name}${a.status === "paused" ? " (paused)" : ""}: ${day.length} move${day.length === 1 ? "" : "s"}${did ? `, ${did}` : ""}. Wallet ${bal === null ? "n/a" : `${bal.toFixed(2)} USDG`}${change}.`);
  }
  if (credits !== null) {
    lines.push("", `Credits: $${credits.toFixed(2)} available.`);
    if (credits < LOW_CREDITS_USD && list.some((a) => a.status === "active")) lines.push(`That's running low. Add credits at ${d.site}/account so your agents keep running.`);
  }
  for (const c of closing) lines.push("", `Closing soon: "${c.title}" closes ${utc(c.closes)}, and your entry has no passing hand-in yet.`);
  return lines.join("\n");
}

/** Sends every linked account its morning summary. Stops at the time budget; never throws. */
export async function sendSummaries(d: SummaryDeps, budgetMs = 30_000) {
  const end = Date.now() + budgetMs;
  const accounts = ((await d.redis.cmd(["SMEMBERS", LINKED])) as string[] | null) ?? [];
  let sent = 0;
  for (const raw of accounts) {
    if (Date.now() > end) break;
    if (!isAddress(raw, { strict: false })) continue;
    const account = getAddress(raw);
    try {
      const chat = await chatOf(d.redis, account);
      const text = chat ? await summaryFor(d, account) : null;
      if (chat && text) {
        await d.send(chat, text);
        sent++;
      }
    } catch {
      /* the next account still gets its summary */
    }
  }
  return sent;
}
