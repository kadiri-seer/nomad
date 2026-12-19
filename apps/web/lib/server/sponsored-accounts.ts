/**
 * Every account that ever had an action paid by Nomad's gas sponsor: the senders of EntryPoint v0.7's
 * UserOperationEvent with Nomad's paymaster, read from Robinhood Chain's Blockscout a page at a time. The accounts and
 * how far it got are kept, so each call only reads what is new.
 */
import type { RedisLike } from "../redis";
import { ENTRY_POINT, PAYMASTER } from "../accounts/chain";
import { ON_CHAIN_FROM, USERS_ON_CHAIN } from "./stats";

const USER_OPERATION_EVENT = "0x49628fd1471006c1482da88028e9ce4dbb080b815c9b0344d39e5a8e6ec1419f";
const BLOCKSCOUT = "https://robinhoodchain.blockscout.com/api";

export async function countSponsoredAccounts(redis: RedisLike, o: { fetch?: typeof fetch; budgetMs?: number; paymaster?: string } = {}) {
  const f = o.fetch ?? fetch;
  const paymaster = (o.paymaster ?? PAYMASTER).toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(paymaster)) return { done: false, error: "no paymaster set" };
  const end = Date.now() + (o.budgetMs ?? 25_000);
  let from = Number((await redis.cmd(["GET", ON_CHAIN_FROM])) ?? 0) || 0;
  for (let page = 0; Date.now() < end && page < 50; page++) {
    const q = new URLSearchParams({ module: "logs", action: "getLogs", address: ENTRY_POINT, fromBlock: String(from), toBlock: "latest", topic0: USER_OPERATION_EVENT, topic0_3_opr: "and", topic3: `0x${paymaster.slice(2).padStart(64, "0")}` });
    const r = await f(`${BLOCKSCOUT}?${q}`, { cache: "no-store", signal: AbortSignal.timeout(20_000) }).catch(() => null);
    const body = (await r?.json().catch(() => null)) as { status?: string; message?: string; result?: { topics?: string[]; blockNumber?: string }[] } | null;
    if (!body || !Array.isArray(body.result)) {
      if (body?.message === "No logs found") return { done: true };
      return { done: false, error: `Blockscout answered ${r?.status ?? "nothing"}` };
    }
    const logs = body.result;
    const senders = logs.map((l) => l.topics?.[2]).filter((t): t is string => typeof t === "string" && t.length === 66).map((t) => `0x${t.slice(26)}`.toLowerCase());
    if (senders.length) await redis.cmd(["SADD", USERS_ON_CHAIN, ...senders]);
    if (logs.length < 1000) {
      // Up to date: next time starts at the last block seen (repeats are harmless in a set).
      const last = Math.max(from, ...logs.map((l) => Number(l.blockNumber)).filter(Number.isFinite));
      await redis.cmd(["SET", ON_CHAIN_FROM, last]);
      return { done: true };
    }
    // A full page: carry on from its last block.
    const last = Math.max(...logs.map((l) => Number(l.blockNumber)).filter(Number.isFinite));
    if (!(last > from)) return { done: false, error: "more than a page of actions in one block" };
    from = last;
    await redis.cmd(["SET", ON_CHAIN_FROM, from]);
  }
  return { done: false };
}
