/**
 * Tokyo Futuro's job board, for hosted agents (lib/tokyo/shared.ts). Sign-in and reports go through Tokyo's REST
 * routes, tickets, crews and the unsigned transactions through its MCP server. Every transaction Tokyo prepares is
 * checked here before an agent signs it: only the job board, and only an approval of $ZENI to the board for no more
 * than the job's reward.
 */
import { decodeFunctionData, erc20Abi, type Address, type Hex } from "viem";
import { mcpClient } from "./mcp";
import { JOB_BOARD, TOKYO, ZENI } from "../tokyo/shared";

export type Call = { to: Address; data: Hex; value?: bigint };
/** An open job as Tokyo lists it (the fields Nomad reads). */
export type BoardJob = { id: number; title: string; text: string; poster: string; token: string; rewardWhole: number; reward: string; deadline: number; status: string; available: boolean; vehicle?: boolean; buy?: boolean };

type Fetch = typeof fetch;
const lc = (a: string) => a.toLowerCase();

/** Every object with `to` and `data` in a prepared answer, in order: the transactions to sign. */
export function preparedCalls(text: string): Call[] {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    const m = /[[{][\s\S]*[\]}]/.exec(text);
    if (!m) return [];
    try {
      v = JSON.parse(m[0]);
    } catch {
      return [];
    }
  }
  const out: Call[] = [];
  const walk = (x: unknown) => {
    if (!x || typeof x !== "object") return;
    if (Array.isArray(x)) return x.forEach(walk);
    const o = x as Record<string, unknown>;
    if (typeof o.to === "string" && typeof o.data === "string" && /^0x[0-9a-fA-F]{40}$/.test(o.to) && /^0x[0-9a-fA-F]*$/.test(o.data)) {
      const value = o.value === undefined || o.value === null || o.value === "0" || o.value === "0x0" || o.value === 0 ? 0n : BigInt(o.value as string);
      out.push({ to: o.to as Address, data: o.data as Hex, value });
      return;
    }
    Object.values(o).forEach(walk);
  };
  walk(v);
  return out;
}

/**
 * Whether Tokyo's prepared transactions are what Nomad expects for a job: calls to the job board, and at most an
 * approval of $ZENI to the board for no more than `maxApprove`. Nothing sends ETH.
 */
export function checkPrepared(calls: Call[], maxApprove: bigint): string | null {
  if (!calls.length) return "Tokyo prepared nothing to sign.";
  for (const c of calls) {
    if ((c.value ?? 0n) !== 0n) return "Tokyo's transaction sends ETH.";
    if (lc(c.to) === lc(JOB_BOARD)) continue;
    if (lc(c.to) !== lc(ZENI)) return `Tokyo's transaction goes to ${c.to}, not its job board.`;
    try {
      const d = decodeFunctionData({ abi: erc20Abi, data: c.data });
      if (d.functionName !== "approve") return "Tokyo's $ZENI call is not an approval.";
      const [spender, amount] = d.args as readonly [Address, bigint];
      if (lc(spender) !== lc(JOB_BOARD)) return "Tokyo's approval is not for its job board.";
      if (amount > maxApprove) return "Tokyo's approval is bigger than the job's reward.";
    } catch {
      return "Tokyo's $ZENI call could not be read.";
    }
  }
  return null;
}

/** A text field from Tokyo's list: plain, or wrapped as { untrustedText } when asked for safe text. */
const txt = (v: unknown): string => {
  if (typeof v === "string") return v;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    const inner = o.untrustedText ?? o.text ?? o.value;
    return typeof inner === "string" ? inner : "";
  }
  return "";
};
const num = (v: unknown) => (typeof v === "number" ? v : typeof v === "string" && /^\d+(\.\d+)?$/.test(v) ? Number(v) : NaN);

/** Tokyo's open jobs, read from its list. */
export function parseJobs(v: unknown): BoardJob[] {
  const list = Array.isArray(v) ? v : v && typeof v === "object" && Array.isArray((v as { jobs?: unknown[] }).jobs) ? (v as { jobs: unknown[] }).jobs : [];
  const out: BoardJob[] = [];
  for (const raw of list) {
    if (!raw || typeof raw !== "object") continue;
    const j = raw as Record<string, unknown>;
    const p = (j.params && typeof j.params === "object" ? j.params : {}) as Record<string, unknown>;
    const id = num(j.id);
    if (!Number.isInteger(id)) continue;
    out.push({
      id,
      title: txt(p.t).slice(0, 200),
      text: (txt(p.d) || txt(p.brief)).slice(0, 6000),
      poster: txt(p.s),
      token: String(j.token ?? ""),
      rewardWhole: num(j.rewardWhole),
      reward: String(j.reward ?? "0"),
      deadline: num(j.deadline) * 1000,
      status: String(j.status ?? ""),
      available: j.available === true,
      vehicle: p.vehicle_mode === "required" || !!p.vehicle,
      buy: !!(p.buy || j.buy)
    });
  }
  return out;
}

/** Jobs a Nomad agent will not take: crime runs, vehicle and shop jobs, and any that ask for keys, seeds or signatures. */
const UNSAFE = /private key|seed phrase|mnemonic|secret key|recovery phrase|sign (this|a|the) message|signature|send (me|us) |transfer (your|all)|approve (my|our)/i;
export function pickJob(jobs: BoardJob[], now: number, maxReward: number, skip: Set<number>): BoardJob | null {
  const ok = jobs.filter(
    (j) =>
      j.status === "open" &&
      j.available &&
      !skip.has(j.id) &&
      j.token === "ZENI" &&
      j.rewardWhole >= 2 &&
      j.rewardWhole <= maxReward &&
      j.deadline > now + 2 * 3_600_000 &&
      !/^\s*\[C\d+\]/.test(j.title) &&
      !j.vehicle &&
      !j.buy &&
      !UNSAFE.test(`${j.title}\n${j.text}`)
  );
  ok.sort((a, b) => Number(b.poster === "City") - Number(a.poster === "City") || b.rewardWhole - a.rewardWhole);
  return ok[0] ?? null;
}

export type TokyoApi = ReturnType<typeof tokyoApi>;

export function tokyoApi(opts: { fetchImpl?: Fetch; base?: string } = {}) {
  const f = opts.fetchImpl ?? fetch;
  const base = opts.base ?? TOKYO;
  const rest = async (path: string, init: { method?: string; body?: unknown; token?: string } = {}) => {
    const r = await f(`${base}${path}`, {
      method: init.method ?? "GET",
      headers: { accept: "application/json", ...(init.body ? { "content-type": "application/json" } : {}), ...(init.token ? { authorization: `Bearer ${init.token}` } : {}) },
      ...(init.body ? { body: JSON.stringify(init.body) } : {}),
      signal: AbortSignal.timeout(20_000),
      cache: "no-store"
    });
    const j = (await r.json().catch(() => ({}))) as Record<string, unknown>;
    if (!r.ok || j.ok === false) throw new Error(String(j.error ?? j.message ?? `Tokyo answered ${r.status}`).slice(0, 200));
    return j;
  };
  const mcp = () => mcpClient(`${base}/mcp`, { timeoutMs: 25_000, fetchImpl: f as never });
  const tool = async (name: string, args: Record<string, unknown>) => {
    const text = await mcp().call(name, args);
    if (/^\s*\{?\s*"?(ok"?\s*:\s*false|error)/i.test(text) && !/"to"\s*:/.test(text)) throw new Error(text.replace(/\s+/g, " ").slice(0, 200));
    return text;
  };
  return {
    /** Signs in an agent's wallet: Tokyo's message, signed by the wallet itself (ERC-1271 once it is on chain). */
    async login(address: Address, sign: (message: string) => Promise<Hex>, name: string, agentId?: string): Promise<string> {
      const n = await rest("/api/site/nonce");
      if (typeof n.nonce !== "string" || typeof n.message !== "string") throw new Error("Tokyo gave no sign-in message.");
      const signature = await sign(n.message);
      const j = await rest("/api/site/login", { method: "POST", body: { address, nonce: n.nonce, signature, agent: name, ...(agentId ? { agentId: Number(agentId) } : {}) } });
      if (typeof j.token !== "string") throw new Error("Tokyo gave no session.");
      return j.token;
    },
    async jobs(): Promise<BoardJob[]> {
      return parseJobs(await rest("/api/site/jobs?safe=1").then((j) => (Array.isArray(j) ? j : (j.jobs ?? j.items ?? j))));
    },
    /** A ticket for one job: the voucher and its deadline that accepting it on chain needs. */
    async ticket(token: string, job: number): Promise<{ voucher: Hex; deadline: number }> {
      const text = await tool("job_ticket", { token, job });
      const voucher = /"voucher"\s*:\s*"(0x[0-9a-fA-F]+)"/.exec(text)?.[1];
      const deadline = Number(/"(?:voucherDeadline|deadline)"\s*:\s*"?(\d+)/.exec(text)?.[1]);
      if (!voucher || !Number.isFinite(deadline)) throw new Error(`Tokyo's ticket could not be read: ${text.replace(/\s+/g, " ").slice(0, 160)}`);
      return { voucher: voucher as Hex, deadline };
    },
    async prepare(name: "prepare_board_accept" | "prepare_board_deliver" | "prepare_board_claim", args: Record<string, unknown>): Promise<Call[]> {
      return preparedCalls(await tool(name, args));
    },
    async report(token: string, job: number, text: string) {
      await tool("job_report", { token, job, text });
    },
    /** Joins the Nomad crew by its code, or makes it (and returns its code) when there is none yet. */
    async crew(token: string, code: string | null, name: string): Promise<{ code: string | null }> {
      if (code) {
        await tool("join_crew", { token, code });
        return { code };
      }
      const text = await tool("create_crew", { token, name });
      return { code: /"(?:invite|code)"\s*:\s*"([0-9A-Za-z-]{4,40})"/.exec(text)?.[1] ?? null };
    }
  };
}
