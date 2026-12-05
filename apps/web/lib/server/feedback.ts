/**
 * Questions and feedback from Nomad accounts to the team. A person sends a message from the account page or from
 * Telegram; the team sees every thread in its inbox and answers; the answer shows on the person's account page and
 * reaches their Telegram when linked. Nothing here is public.
 */
import { randomBytes } from "node:crypto";
import { scanText } from "@nomad/security";
import type { RedisLike } from "../redis";
import { FEEDBACK_MAX, type FeedbackThread } from "../feedback/shared";
import { WEBSITE } from "../site";

const THREAD = (id: string) => `nomad:fb:${id}`;
const ALL = "nomad:fb:all";
const OF = (account: string) => `nomad:fb:of:${account.toLowerCase()}`;
/** New messages a day, per account (replies in a thread count too). */
export const FEEDBACK_PER_DAY = 8;

export class FeedbackError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export type FeedbackDeps = {
  redis: RedisLike;
  now(): number;
  /** Tells an account something in its linked Telegram chat, if any. */
  notify?(account: string, text: string): Promise<void>;
  /** Nomad's team accounts, told of each new message. */
  team: string[];
};

const short = (a: string) => `${a.slice(0, 6)}...${a.slice(-4)}`;
const clip = (t: string, n: number) => (t.length <= n ? t : `${t.slice(0, n - 3).trimEnd()}...`);

function clean(text: unknown) {
  const t = typeof text === "string" ? text.replace(/\r\n/g, "\n").trim() : "";
  if (!t) throw new FeedbackError(400, "Write your message first.");
  if (t.length > FEEDBACK_MAX) throw new FeedbackError(400, `Keep it under ${FEEDBACK_MAX} characters.`);
  if (scanText(t, "message.md").length) throw new FeedbackError(400, "That looks like it holds a key or password, so it wasn't sent. Never send keys to anyone, Nomad included.");
  return t;
}

export function feedback(d: FeedbackDeps) {
  const get = async (id: string): Promise<FeedbackThread | null> => {
    const raw = await d.redis.cmd(["GET", THREAD(id)]);
    return typeof raw === "string" ? (JSON.parse(raw) as FeedbackThread) : null;
  };
  const put = async (t: FeedbackThread) => {
    await d.redis.cmd(["SET", THREAD(t.id), JSON.stringify(t)]);
    await d.redis.cmd(["ZADD", ALL, t.last, t.id]);
    await d.redis.cmd(["ZADD", OF(t.account), t.last, t.id]);
  };
  const list = async (key: string, n: number) => {
    const ids = (((await d.redis.cmd(["ZRANGEBYSCORE", key, "-inf", "+inf"])) as string[] | null) ?? []).reverse().slice(0, n);
    return (await Promise.all(ids.map(get))).filter((t): t is FeedbackThread => !!t);
  };
  const limited = async (account: string) => {
    const k = `nomad:fb:count:${account.toLowerCase()}:${new Date(d.now()).toISOString().slice(0, 10)}`;
    const n = Number(await d.redis.cmd(["INCR", k]));
    if (n === 1) await d.redis.cmd(["EXPIRE", k, 2 * 86_400]);
    return n > FEEDBACK_PER_DAY;
  };
  /** One clear notice per message: who, from where, how many of theirs are waiting, the message, and where to answer. */
  const tellTeam = async (account: string, text: string, kind: "new" | "reply", via: "site" | "telegram" = "site") => {
    if (!d.notify) return;
    const theirs = await list(OF(account), 30).catch(() => []);
    const waiting = theirs.filter((t) => t.status === "open").length;
    const head = kind === "new" ? `New message from ${short(account)}` : `${short(account)} replied`;
    const meta = [via === "telegram" ? "sent from Telegram" : "sent from the site", waiting > 1 ? `${waiting} of theirs waiting` : ""].filter(Boolean).join(" · ");
    const body = `${head}\n${meta}\n\n${clip(text, 1200)}\n\nAnswer: ${WEBSITE}/account#feedback`;
    for (const t of d.team) await d.notify(t, body).catch(() => undefined);
  };

  return {
    /** A new thread from an account. */
    async send(account: string, text: unknown, via: "site" | "telegram" = "site") {
      const t = clean(text);
      if (await limited(account)) throw new FeedbackError(429, `That's ${FEEDBACK_PER_DAY} messages today. Send more tomorrow.`);
      const now = d.now();
      const thread: FeedbackThread = { id: randomBytes(9).toString("base64url"), account: account.toLowerCase(), at: now, last: now, status: "open", posts: [{ at: now, by: "you", text: t }], via };
      await put(thread);
      await tellTeam(account, t, "new", via);
      return thread;
    },

    /** The account adds to one of its own threads, which opens it again. */
    async reply(account: string, id: unknown, text: unknown) {
      const thread = typeof id === "string" ? await get(id) : null;
      if (!thread || thread.account !== account.toLowerCase()) throw new FeedbackError(404, "That conversation isn't yours, or doesn't exist.");
      const t = clean(text);
      if (await limited(account)) throw new FeedbackError(429, `That's ${FEEDBACK_PER_DAY} messages today. Send more tomorrow.`);
      thread.posts.push({ at: d.now(), by: "you", text: t });
      thread.last = d.now();
      thread.status = "open";
      await put(thread);
      await tellTeam(account, t, "reply", thread.via);
      return thread;
    },

    mine: (account: string) => list(OF(account), 30),

    /** The team's inbox: newest activity first, open ones before the rest. */
    async inbox() {
      const all = await list(ALL, 100);
      return [...all.filter((t) => t.status === "open"), ...all.filter((t) => t.status !== "open")];
    },

    /** The team answers a thread; the account hears it in Telegram when linked. */
    async answer(id: unknown, text: unknown) {
      const thread = typeof id === "string" ? await get(id) : null;
      if (!thread) throw new FeedbackError(404, "There's no conversation by that id.");
      const t = clean(text);
      thread.posts.push({ at: d.now(), by: "team", text: t });
      thread.last = d.now();
      thread.status = "answered";
      await put(thread);
      if (d.notify) await d.notify(thread.account, `The Nomad team answered your message:\n\n${clip(t, 2500)}\n\nReply on your account page, under Questions and feedback.`).catch(() => undefined);
      return thread;
    },

    async close(id: unknown) {
      const thread = typeof id === "string" ? await get(id) : null;
      if (!thread) throw new FeedbackError(404, "There's no conversation by that id.");
      thread.status = "closed";
      await d.redis.cmd(["SET", THREAD(thread.id), JSON.stringify(thread)]);
      return thread;
    }
  };
}
export type Feedback = ReturnType<typeof feedback>;
