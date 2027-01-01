"use client";

/**
 * A person's agents on their account page: each one's status and latest move, and for each agent its wallet,
 * holdings and moves, with Fund, Withdraw, Pause or Resume, and how often it runs.
 */
import { HIDE_FROM_LIVE_ACTION, SHOW_ON_LIVE_ACTION } from "@/lib/live/shared";
import { useCallback, useEffect, useState } from "react";
import { encodeFunctionData, erc20Abi, keccak256, parseUnits, toHex, type Address, type Hex } from "viem";
import { USDG } from "@/lib/accounts/chain";
import { accountClient, fmtUsdg, publicClient, rememberTokens, type Call } from "@/lib/accounts/client";
import { BORROW_CAPS, BORROW_OFF, borrowAction, VAULT_ABI } from "@/lib/longbow/shared";
import { passportPage } from "@/lib/erc8004/shared";
import { receiptCheckUrl } from "@/lib/tensorgrid/shared";
import { BOND_TOPUP_USD, REWARD_MAX_ZENI, tokyoAction, type TokyoRecord } from "@/lib/tokyo/shared";
import { RAETO_MODELS, raetoAiAction } from "@/lib/raeto/shared";
import { BureauLine } from "../BureauLine";
import { DEFAULT_RESEARCH, DEFAULT_STOCKS, IDLE_CASH_OFF, IDLE_CASH_PCTS, idleCashAction, hiresAction, type HireLimits, limitsAction, MAX_PER_TRADE_USD, MAX_TRADES_PER_DAY, ownerActionMessage, payGrantAction, ponsGrantAction, longbowGrantAction, passportGrantAction, PASSPORT_ACTION, tokyoGrantAction, everyLabel, runEveryOptions, viewMessage, type Move, type Position } from "@/lib/agents/shared";
import { grantSession } from "@/lib/agents/wallet";
import { hostedEnterMessage } from "@/lib/bounties/shared";
import { OutsideEnter } from "./BountyOutside";
import { Sheet } from "./Sheet";
import { writeSnapshot } from "./snapshot";
import type { Client, Confirm } from "./types";
import type { Portfolio } from "@/lib/server/agent-portfolio";

type AgentView = {
  id: string;
  terminal?: { device: string; at: number };
  listings?: string[];
  name: string;
  template: "trader" | "blank" | "researcher" | "stocks";
  status: "active" | "paused";
  account: Address;
  salt: string;
  runEveryHours: number;
  limits: { perTradeUsd: string; tradesPerDay: number };
  hires?: HireLimits;
  /** Its runner key can sign for its wallet, so Stoa calls are paid from its own USDG. */
  sessionSigns?: boolean;
  waitingFor: string | null;
  lastMove?: Move | null;
  /** Trading on Hyperliquid or Polymarket instead of Robinhood Chain. */
  venue?: string;
  /** Idle cash in Longbow: the most of its cash it may keep in Longbow's USDG vault. */
  idleCash?: { pct: number };
  /** Set while it may hold shares of Longbow's USDG vault. */
  longbowVault?: Address;
  /** Borrowing on Longbow: the most it may owe, in USDG. */
  borrow?: { maxUsd: number };
  /** Its AI through its creator's Raeto account, on this model. */
  raeto?: { model: string };
  /** Tokyo Futuro city jobs: on or off, whether its key may work the board, and its jobs so far. */
  tokyoOn?: boolean;
  live?: boolean;
  sessionTokyo?: boolean;
  tokyo?: TokyoRecord;
  /** Its ERC-8004 identity, once registered; its key may register one; tries that failed. */
  passport?: { id: string; tx: string; at: number };
  sessionRegistry?: boolean;
  passportTries?: number;
  /** Its runner key may use Longbow (its grant includes the vault and Morpho Blue). */
  sessionLongbow?: boolean;
  /** Its open Longbow loan, if any. */
  loan?: { symbol: string };
  /** Receipts of the TensorGrid jobs it paid for, newest first. */
  tgReceipts?: { model: string; usdg: string; leaf: string | null; paymentTx: string; at: number }[];
};

/** The hire limits a creator can pick: hires a day, and the most per hire in USDG. */
const HIRE_CHOICES: [number, string][] = [
  [1, "0.25"],
  [3, "0.25"],
  [5, "0.50"],
  [10, "1.00"]
];

const fail = (e: unknown) => window.dispatchEvent(new CustomEvent("nomad-account-error", { detail: (e as Error)?.message ?? "Something went wrong." }));
const ago = (t: number) => {
  const m = Math.round((Date.now() - t) / 60_000);
  return m < 1 ? "just now" : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`;
};
const erc20Balance = (token: Address, holder: Address) => publicClient.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [holder] });
const transfer = (token: Address, to: Address, amount: bigint): Call => ({ to: token, data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [to, amount] }) });

export function MyAgents({ client, onConfirm, version, onAgents }: { client: Client; onConfirm: (c: Confirm) => void; version: number; onAgents?: (wallets: Address[]) => void }) {
  const owner = client.account.address as Address;
  const [agents, setAgents] = useState<AgentView[] | null>(null);
  const [open, setOpen] = useState<AgentView | null>(null);
  const [bountyStatus, setBountyStatus] = useState<Record<string, string>>({});
  const [entering, setEntering] = useState<string | null>(null);
  const [values, setValues] = useState<Record<string, Portfolio>>({});
  useEffect(() => {
    const id = new URLSearchParams(window.location.search).get("bounty");
    if (id && /^[a-z0-9-]{1,60}$/.test(id)) setEntering(id);
  }, []);
  const load = useCallback(async () => {
    fetch(`/api/bounties/status?owner=${owner}`, { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : { entries: [] }))
      .then((j: { entries: { agentId?: string; status: string }[] }) => setBountyStatus(Object.fromEntries(j.entries.filter((e) => e.agentId).map((e) => [e.agentId!, e.status]))))
      .catch(() => undefined);
    try {
      // Moves and reports are only for the creator: the sign-in wallet signs to see them (no prompt).
      // If signing is not ready, the list still shows, without the latest moves.
      const signed = async () => {
        const at = Date.now();
        const signature = await client.owner.signMessage({ message: viewMessage(client.signer, at) });
        return fetch("/api/agents/mine", { method: "POST", cache: "no-store", headers: { "content-type": "application/json" }, body: JSON.stringify({ signer: client.signer, at, signature }) });
      };
      const r = await signed().catch(() => fetch(`/api/agents/mine?owner=${owner}`, { cache: "no-store" }));
      const j = await r.json();
      setAgents(r.ok ? j.agents : []);
      if (r.ok) onAgents?.((j.agents as AgentView[]).map((a) => a.account));
      if (r.ok) writeSnapshot({ agents: (j.agents as AgentView[]).map((a) => ({ name: a.name, status: a.status })) });
      // What each is worth, after the list shows (it reads prices and the chain).
      if (r.ok && j.agents.length)
        loadPortfolios(client)
          .then((list) => setValues(Object.fromEntries(list.map((p) => [p.id, p]))))
          .catch(() => undefined);
    } catch {
      setAgents([]);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [owner]);
  useEffect(() => {
    load();
  }, [load, version]);

  const enterSheet = entering && agents && (
    <EnterSheet
      client={client}
      bountyId={entering}
      agents={agents}
      onClose={() => {
        setEntering(null);
        window.history.replaceState(null, "", window.location.pathname);
        load();
      }}
    />
  );
  if (!agents || agents.length === 0) return enterSheet || null;
  return (
    <section className="acct-card" aria-labelledby="my-agents">
      {enterSheet}
      <h2 id="my-agents" className="acct-h3">
        Your agents
      </h2>
      {agents.map((a) => (
        <button key={a.id} type="button" className="acct-option" onClick={() => setOpen(a)}>
          <span>
            <strong>
              {a.name} <span className="acct-small">· {a.status === "active" ? "Running" : "Paused"}{values[a.id] ? ` · ${worth(values[a.id])}` : ""}{values[a.id]?.loan ? ` · owes ${usd(values[a.id].loan!.debtUsd)} on Longbow${values[a.id].loan!.health !== null ? `, health ${values[a.id].loan!.health!.toFixed(2)}` : ""}` : a.loan ? " · has a Longbow loan" : ""}</span>
            </strong>
            <span className="acct-small">{bountyStatus[a.id] ?? (a.waitingFor ? `Waiting for ${a.waitingFor}` : a.lastMove ? `${a.lastMove.text.slice(0, 90)} (${ago(a.lastMove.at)})` : "No runs yet")}</span>
          </span>
          <span aria-hidden="true">›</span>
        </button>
      ))}
      {open && (
        <AgentSheet
          client={client}
          agent={open}
          onClose={() => {
            setOpen(null);
            load();
          }}
          onConfirm={(c) => {
            setOpen(null);
            onConfirm(c);
          }}
          onChanged={(a) => {
            setOpen(a);
            load();
          }}
        />
      )}
    </section>
  );
}

function AgentSheet({ client, agent, onClose, onConfirm, onChanged }: { client: Client; agent: AgentView; onClose: () => void; onConfirm: (c: Confirm) => void; onChanged: (a: AgentView) => void }) {
  const [moves, setMoves] = useState<Move[]>([]);
  const [positions, setPositions] = useState<Position[]>([]);
  const [usdg, setUsdg] = useState<bigint | null>(null);
  const [fund, setFund] = useState("5");
  const [busy, setBusy] = useState(false);
  const main = client.account.address as Address;

  useEffect(() => {
    const at = Date.now();
    client.owner
      .signMessage({ message: ownerActionMessage(agent.id, "view", at) })
      .then((signature) => fetch(`/api/agents/one/${agent.id}`, { method: "POST", cache: "no-store", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "view", at, signature }) }))
      .then((r) => r.json())
      .then((j) => {
        setMoves(j.moves ?? []);
        setPositions(j.positions ?? []);
      })
      .catch(() => undefined);
    erc20Balance(USDG, agent.account).then(setUsdg).catch(() => setUsdg(null));
  }, [agent.id, agent.account]);

  const change = async (action: "pause" | "resume" | "schedule" | "hires", runEveryHours?: number, hires?: HireLimits | null) => {
    setBusy(true);
    try {
      const at = Date.now();
      const label = action === "schedule" ? `run every ${runEveryHours} hours` : action === "hires" ? hiresAction(hires ?? null) : action;
      const signature = await client.owner.signMessage({ message: ownerActionMessage(agent.id, label, at) });
      const r = await fetch(`/api/agents/one/${agent.id}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action, at, signature, runEveryHours, hires }) });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error ?? "That did not go through.");
      onChanged({ ...agent, ...j.agent });
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };

  /** A new grant for its runner key that adds signing, so Stoa calls are paid from the agent's own USDG. */
  const letPay = async () => {
    setBusy(true);
    try {
      onChanged({ ...agent, ...(await newGrant(client, agent, "pay-grant")) });
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };

  const doFund = async () => {
    let amount: bigint;
    try {
      amount = parseUnits(fund || "0", 6);
    } catch {
      return fail(new Error("Enter an amount in USDG."));
    }
    if (amount <= 0n) return fail(new Error("Enter an amount in USDG."));
    if (amount < 100_000n) return fail(new Error("Fund at least 0.10 USDG."));
    const have = await erc20Balance(USDG, main).catch(() => null);
    if (have !== null && have < amount) return fail(new Error(`Your account has ${fmtUsdg(have)} USDG. Add funds first, or fund a smaller amount.`));
    onConfirm({
      title: `Fund ${agent.name}`,
      amount: `-${fmtUsdg(amount)} USDG`,
      amountNote: "to the agent's own wallet",
      rows: [
        ["To", `Agent wallet ${agent.account.slice(0, 6)}...${agent.account.slice(-4)}`],
        ["Network fee", "Included"]
      ],
      note: "You can take it all back with Withdraw at any time.",
      build: async () => [transfer(USDG, agent.account, amount)],
      done: { title: "Funded", body: `${fmtUsdg(amount)} USDG is in ${agent.name}'s wallet.` }
    });
  };

  const doWithdraw = async () => {
    setBusy(true);
    try {
      const via = await accountClient(client.owner, BigInt(agent.salt), client.getToken);
      if (via.account.address.toLowerCase() !== agent.account.toLowerCase()) throw new Error("This agent's wallet is not yours to withdraw from.");
      const tokens: { token: Address; symbol: string; amount: bigint }[] = [];
      // Idle cash in Longbow comes back to the agent's wallet first, then out with the rest (as much as the vault has free).
      const vaultCalls: Call[] = [];
      let fromVault = 0n;
      let stillLent = false;
      if (agent.longbowVault) {
        const vault = agent.longbowVault;
        const read = (functionName: "balanceOf" | "maxRedeem", arg: Address) => publicClient.readContract({ address: vault, abi: VAULT_ABI, functionName, args: [arg] }) as Promise<bigint>;
        const [shares, free] = await Promise.all([read("balanceOf", agent.account), read("maxRedeem", agent.account)]);
        const redeem = free < shares ? free : shares;
        if (redeem > 0n) {
          fromVault = (await publicClient.readContract({ address: vault, abi: VAULT_ABI, functionName: "previewRedeem", args: [redeem] })) as bigint;
          vaultCalls.push({ to: vault, data: encodeFunctionData({ abi: VAULT_ABI, functionName: "redeem", args: [redeem, agent.account, agent.account] }) });
        }
        stillLent = redeem < shares;
      }
      const u = (await erc20Balance(USDG, agent.account)) + fromVault;
      if (u > 0n) tokens.push({ token: USDG, symbol: "USDG", amount: u });
      for (const p of positions) {
        const b = await erc20Balance(p.token, agent.account).catch(() => 0n);
        if (b > 0n) tokens.push({ token: p.token, symbol: p.symbol, amount: b });
      }
      if (!tokens.length) throw new Error("The agent's wallet is empty.");
      onConfirm({
        via,
        title: `Withdraw from ${agent.name}`,
        amount: u > 0n ? `+${fmtUsdg(u)} USDG` : `+${tokens.length} token${tokens.length > 1 ? "s" : ""}`,
        amountNote: "back to your account",
        rows: [...tokens.filter((t) => t.token !== USDG).map((t) => ["Also", t.symbol] as [string, string]), ["To", "Your account"], ["Network fee", "Included"]],
        note: [
          stillLent ? "Part of its idle cash is lent out in Longbow right now and stays there; withdraw again later to take it." : "",
          agent.loan ? `Its ${agent.loan.symbol} stays posted for its Longbow loan, and without USDG in its wallet Nomad cannot pay the loan down if the price falls. Turn borrowing off first: Nomad repays the loan within 15 minutes and its ${agent.loan.symbol} comes back.` : "",
          agent.status === "active" ? "Pause the agent too if you do not want it to trade when it is funded again." : ""
        ]
          .filter(Boolean)
          .join(" ") || undefined,
        build: async () => {
          // The tokens show in the account's Other tokens, where they can be sold for USDG or sent.
          rememberTokens(main, tokens.filter((t) => t.token !== USDG).map((t) => t.token));
          return [...vaultCalls, ...tokens.map((t) => transfer(t.token, main, t.amount))];
        },
        done: { title: "Withdrawn", body: "Everything in the agent's wallet is back in your account. Tokens other than USDG are under Other tokens, where you can sell or send them." }
      });
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Sheet title={agent.name} onClose={onClose}>
      <p className="acct-small">
        {agent.template === "researcher"
          ? "Researcher · writes you a report each run, never trades"
          : `${templateLabel(agent.template)} · up to ${agent.limits.perTradeUsd} USDG a trade, ${agent.limits.tradesPerDay} a day`}{" "}
        · {agent.status === "active" ? "Running" : "Paused"}
      </p>
      {(agent.template !== "researcher" || (agent.hires && agent.sessionSigns)) && (
      <>
      <div className="acct-between">
        <span>Its wallet</span>
        <strong>{usdg === null ? "..." : `${fmtUsdg(usdg)} USDG`}</strong>
      </div>
      <code className="acct-address">{agent.account}</code>
      <Passport client={client} agent={agent} onChanged={onChanged} />
      <TensorGridLine agent={agent} />
      <PortfolioView client={client} agentId={agent.id} hasPositions={positions.length > 0} />
      <div className="acct-grid2">
        <input className="acct-input" aria-label="Amount to fund, in USDG" value={fund} inputMode="decimal" onChange={(e) => setFund(e.target.value.replace(/[^0-9.]/g, "").slice(0, 10))} />
        <button type="button" className="acct-primary" onClick={doFund} disabled={busy}>
          Fund
        </button>
      </div>
      </>
      )}
      <div className="acct-grid2">
        <button type="button" className="acct-secondary" onClick={doWithdraw} disabled={busy}>
          Withdraw all
        </button>
        <button type="button" className="acct-secondary" onClick={() => change(agent.status === "active" ? "pause" : "resume")} disabled={busy}>
          {agent.status === "active" ? "Pause" : "Resume"}
        </button>
      </div>
      <label className="acct-field">
        <span>How often it runs</span>
        <select value={agent.runEveryHours} disabled={busy} onChange={(e) => change("schedule", Number(e.target.value))}>
          {runEveryOptions(agent.template).map((h) => (
            <option key={h} value={h}>
              {everyLabel(h)}
            </option>
          ))}
        </select>
      </label>
      {agent.template !== "researcher" && <LimitsEditor client={client} agent={agent} onChanged={onChanged} />}
      {!agent.venue && <IdleCashEditor client={client} agent={agent} onChanged={onChanged} />}
      {!agent.venue && agent.template === "blank" && <BorrowEditor client={client} agent={agent} onChanged={onChanged} />}
      <TokyoEditor client={client} agent={agent} onChanged={onChanged} />
      <RaetoEditor client={client} agent={agent} onChanged={onChanged} />
      <LiveEditor client={client} agent={agent} onChanged={onChanged} />
      {agent.terminal && <TerminalLink client={client} agent={agent} onChanged={onChanged} />}
      {agent.template !== "trader" && <ListingsEditor client={client} agent={agent} onChanged={onChanged} />}
      <label className="acct-field">
        <span>Paid help</span>
        <select
          value={agent.hires ? `${agent.hires.perDay}:${agent.hires.maxUsd}` : "off"}
          disabled={busy}
          onChange={(e) => {
            const [perDay, maxUsd] = e.target.value.split(":");
            change("hires", undefined, e.target.value === "off" ? null : { perDay: Number(perDay), maxUsd });
          }}
        >
          <option value="off">Off</option>
          {agent.hires && !HIRE_CHOICES.some(([d, m]) => d === agent.hires!.perDay && m === agent.hires!.maxUsd) && (
            <option value={`${agent.hires.perDay}:${agent.hires.maxUsd}`}>
              Up to {agent.hires.perDay} a day, {agent.hires.maxUsd} USDG each
            </option>
          )}
          {HIRE_CHOICES.map(([d, m]) => (
            <option key={`${d}:${m}`} value={`${d}:${m}`}>
              Up to {d} a day, {m} USDG each
            </option>
          ))}
        </select>
      </label>
      {agent.hires && (
        <p className="acct-small">
          During its runs it can hire agents on Zero Lux, buy calls of Stoa&apos;s agent services and run TensorGrid jobs (market scans, backtests, text and images), within these limits.{" "}
          {agent.sessionSigns
            ? "A Stoa call is paid from its own wallet's USDG when it has enough, gaslessly; otherwise, and for Zero Lux hires, it comes out of your credits. TensorGrid jobs are paid only from its own wallet, gaslessly, each with a receipt on chain."
            : "Each comes out of your credits. TensorGrid jobs need its wallet to pay, below."}{" "}
          If nothing was paid, the credits come back; a payment that went through cannot be undone.
        </p>
      )}
      {agent.hires && !agent.sessionSigns && (
        <div className="acct-stack">
          <button type="button" className="acct-secondary" onClick={letPay} disabled={busy}>
            Pay from its wallet
          </button>
          <p className="acct-small">Its own USDG pays for Stoa calls and TensorGrid jobs instead of your credits. This lets Nomad&apos;s runner key also sign payments for its wallet, which Nomad uses only for those, within these limits. You sign twice; nothing is sent.</p>
        </div>
      )}
      {agent.template !== "trader" && <Instructions client={client} agent={agent} />}
      <h3 className="acct-h3">{agent.template === "researcher" ? "Reports" : "Moves"}</h3>
      <ol className="acct-moves">
        {moves.length === 0 && <li className="acct-small">No moves yet.</li>}
        {moves.map((m, i) => (
          <li key={i}>
            <span className="acct-small">{ago(m.at)}</span>
            <span style={m.report ? { whiteSpace: "pre-line" } : undefined}>{m.text}</span>
            {m.viaNomad && <span className="acct-small">AI: Nomad&apos;s, not Raeto</span>}
            {m.tx && (
              <a href={`https://robinhoodchain.blockscout.com/tx/${m.tx as Hex}`} target="_blank" rel="noopener noreferrer" className="acct-small">
                Transaction
              </a>
            )}
            {!m.tx && m.link?.startsWith("https://app.hyperliquid.xyz/") && (
              <a href={m.link} target="_blank" rel="noopener noreferrer" className="acct-small">
                On Hyperliquid
              </a>
            )}
          </li>
        ))}
      </ol>
    </Sheet>
  );
}

/** Each agent's worth, for its creator: signed by the sign-in wallet like the moves (no prompt). */
async function loadPortfolios(client: Client, id?: string): Promise<Portfolio[]> {
  const at = Date.now();
  const signature = await client.owner.signMessage({ message: viewMessage(client.signer, at) });
  const r = await fetch("/api/agents/portfolio", { method: "POST", cache: "no-store", headers: { "content-type": "application/json" }, body: JSON.stringify({ signer: client.signer, at, signature, id }) });
  const j = await r.json();
  return r.ok ? (j.portfolios as Portfolio[]) : [];
}

const usd = (n: number) => `$${Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const signed = (n: number) => `${n > 0 ? "+" : n < 0 ? "-" : ""}${usd(n)}`;
const pct = (n: number) => `${n > 0 ? "+" : ""}${n.toFixed(1)}%`;
/** "$5.12, +2.4%" for the list: its value, and up or down on what was put in when that is known. */
const worth = (p: Portfolio) => `${p.partial ? "about " : ""}${usd(p.valueUsd)}${p.pnlPct !== null ? `, ${pct(p.pnlPct)}` : ""}`;

/** The agent's worth in its sheet: value now, up or down on what you put in, and each holding. */
function PortfolioView({ client, agentId, hasPositions }: { client: Client; agentId: string; hasPositions: boolean }) {
  const [p, setP] = useState<Portfolio | null | undefined>(undefined);
  useEffect(() => {
    loadPortfolios(client, agentId)
      .then((list) => setP(list[0] ?? null))
      .catch(() => setP(null));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agentId]);
  if (p === undefined) return hasPositions ? <p className="acct-small">Working out what it holds is worth...</p> : null;
  if (p === null) return null;
  return (
    <div className="pf">
      <div className="acct-between">
        <span>Value now</span>
        <strong>
          {p.partial ? "about " : ""}
          {usd(p.valueUsd)}
        </strong>
      </div>
      {p.pnlUsd !== null && p.pnlPct !== null && p.putInUsd !== null && (
        <div className="acct-between">
          <span className="acct-small">On the {usd(p.putInUsd)} you put in</span>
          <span className={`acct-small ${p.pnlUsd >= 0 ? "pf-up" : "pf-down"}`}>
            {signed(p.pnlUsd)} ({pct(p.pnlPct)})
          </span>
        </div>
      )}
      {!!p.longbowUsd && (
        <div className="acct-between">
          <span className="acct-small">In Longbow (idle cash)</span>
          <span className="acct-small">{usd(p.longbowUsd)}</span>
        </div>
      )}
      {p.loan && (
        <>
          <div className="acct-between">
            <span className="acct-small">Posted on Longbow ({p.loan.symbol})</span>
            <span className="acct-small">{usd(p.loan.collateralUsd)}</span>
          </div>
          <div className="acct-between">
            <span className="acct-small">Borrowed on Longbow</span>
            <span className="acct-small">-{usd(p.loan.debtUsd)}</span>
          </div>
          {p.loan.health !== null && (
            <p className="acct-small">
              Loan health {p.loan.health.toFixed(2)}
              {p.loan.liquidationPrice !== null ? `, liquidated if ${p.loan.symbol} falls below ${usd(p.loan.liquidationPrice)}` : ""}.
            </p>
          )}
        </>
      )}
      {p.holdings.map((h) => (
        <div className="acct-between" key={h.token}>
          <span className="acct-small">{h.symbol}</span>
          <span className="acct-small">
            {h.valueUsd === null ? "no price" : usd(h.valueUsd)}
            {h.changePct !== null && <span className={h.changePct >= 0 ? "pf-up" : "pf-down"}> {pct(h.changePct)}</span>}
          </span>
        </div>
      ))}
      {p.partial && <p className="acct-small">Stoa has no price for one of its tokens now, so the value leaves it out.</p>}
      {p.hyperliquid && (
        <>
          <div className="acct-between">
            <span className="acct-small">Your Hyperliquid account</span>
            <span className="acct-small">{usd(p.hyperliquid.accountValueUsd)}</span>
          </div>
          {p.hyperliquid.positions.map((x) => (
            <div className="acct-between" key={x.coin}>
              <span className="acct-small">
                {x.coin} {x.side}
              </span>
              <span className={`acct-small ${x.unrealizedPnlUsd >= 0 ? "pf-up" : "pf-down"}`}>{signed(x.unrealizedPnlUsd)}</span>
            </div>
          ))}
        </>
      )}
    </div>
  );
}

/** Changing an agent's trading limits after it was created, signed by its creator. */
function LimitsEditor({ client, agent, onChanged }: { client: Client; agent: AgentView; onChanged: (a: AgentView) => void }) {
  const [per, setPer] = useState(agent.limits.perTradeUsd);
  const [day, setDay] = useState(agent.limits.tradesPerDay);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const perNum = Number(per);
  const valid = /^\d{1,2}(\.\d{1,2})?$/.test(per) && perNum >= 0.1 && perNum <= MAX_PER_TRADE_USD;
  const dirty = perNum !== Number(agent.limits.perTradeUsd) || day !== agent.limits.tradesPerDay;
  const save = async () => {
    setBusy(true);
    try {
      const limits = { perTradeUsd: perNum.toFixed(2), tradesPerDay: day };
      const at = Date.now();
      const signature = await client.owner.signMessage({ message: ownerActionMessage(agent.id, limitsAction(limits), at) });
      const r = await fetch(`/api/agents/one/${agent.id}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "limits", limits, at, signature }) });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error ?? "That did not go through.");
      onChanged({ ...agent, ...j.agent });
      setSaved(true);
      setTimeout(() => setSaved(false), 1500);
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="acct-field">
      <span>Limits</span>
      <div className="acct-grid2">
        <input className="acct-input" aria-label="Most per trade, in USDG" inputMode="decimal" value={per} disabled={busy} onChange={(e) => setPer(e.target.value.replace(/[^0-9.]/g, "").slice(0, 5))} />
        <select aria-label="Trades a day" value={day} disabled={busy} onChange={(e) => setDay(Number(e.target.value))}>
          {Array.from({ length: MAX_TRADES_PER_DAY }, (_, i) => i + 1).map((n) => (
            <option key={n} value={n}>
              {n} {n === 1 ? "trade" : "trades"} a day
            </option>
          ))}
        </select>
      </div>
      <p className="acct-small">Most USDG per trade (0.10 to {MAX_PER_TRADE_USD}), and trades a day.</p>
      {(dirty || saved) && (
        <button type="button" className="acct-secondary" onClick={save} disabled={busy || !valid || saved}>
          {saved ? "Saved" : busy ? "Saving..." : "Save limits"}
        </button>
      )}
    </div>
  );
}

/** Idle cash in Longbow: on at 25, 50 or 75 percent of its cash, or off. Signed by its creator. */
function IdleCashEditor({ client, agent, onChanged }: { client: Client; agent: AgentView; onChanged: (a: AgentView) => void }) {
  const [pct, setPct] = useState<number>(agent.idleCash?.pct ?? 0);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  // Turned on before its wallet key could use Longbow: saving again asks for that permission.
  const dirty = pct !== (agent.idleCash?.pct ?? 0) || (pct > 0 && !agent.sessionLongbow);
  const save = async () => {
    setBusy(true);
    try {
      const on = pct > 0;
      // The first time: its wallet key gets permission to use Longbow (one more signature).
      const granted = on && !agent.sessionLongbow ? await newGrant(client, agent, "longbow-grant") : {};
      const at = Date.now();
      const signature = await client.owner.signMessage({ message: ownerActionMessage(agent.id, on ? idleCashAction(pct) : IDLE_CASH_OFF, at) });
      const r = await fetch(`/api/agents/one/${agent.id}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "idlecash", on, pct, at, signature }) });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error ?? "That did not go through.");
      onChanged({ ...agent, ...granted, ...j.agent, ...(on ? {} : { idleCash: undefined }) });
      setSaved(true);
      setTimeout(() => setSaved(false), 1500);
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="acct-field">
      <span>Idle cash</span>
      <select aria-label="Idle cash in Longbow" value={pct} disabled={busy} onChange={(e) => setPct(Number(e.target.value))}>
        <option value={0}>Keep it all in the wallet</option>
        {IDLE_CASH_PCTS.map((n) => (
          <option key={n} value={n}>
            Up to {n}% in Longbow
          </option>
        ))}
      </select>
      <p className="acct-small">USDG it isn&apos;t using can earn lending interest in Longbow&apos;s USDG vault on Robinhood Chain. It always keeps enough for two trades in its wallet and takes money back before it buys. Lending carries risk: a contract can fail, and taking money out can wait while the vault&apos;s USDG is lent out.{!agent.sessionLongbow && " The first time, you also sign to let its wallet key use Longbow."}</p>
      {(dirty || saved) && (
        <button type="button" className="acct-secondary" onClick={save} disabled={busy || saved}>
          {saved ? "Saved" : busy ? "Saving..." : pct > 0 ? "Save" : "Turn off"}
        </button>
      )}
    </div>
  );
}

/**
 * A new grant for the agent's runner key (signing for Stoa payments, and Longbow for idle cash and borrowing), signed
 * by its creator. It replaces the old one at the runner's next operation.
 */
export async function newGrant(client: Client, agent: Pick<AgentView, "id" | "salt" | "account">, action: "pay-grant" | "longbow-grant" | "passport-grant" | "tokyo-grant" | "pons-grant"): Promise<Partial<AgentView>> {
  const sr = await fetch(`/api/agents/session?signer=${client.signer}&salt=${agent.salt}`, { cache: "no-store" });
  const sj = (await sr.json()) as { account?: Address; sessionAddress?: Address; error?: string };
  if (!sr.ok || !sj.account || !sj.sessionAddress) throw new Error(sj.error ?? "Agents are not switched on yet.");
  if (sj.account.toLowerCase() !== agent.account.toLowerCase()) throw new Error("This agent's wallet is not yours.");
  const via = await accountClient(client.owner, BigInt(agent.salt), client.getToken);
  if (via.account.address.toLowerCase() !== agent.account.toLowerCase()) throw new Error("This agent's wallet is not yours.");
  const grant = await grantSession(via.account, sj.sessionAddress);
  const at = Date.now();
  const label = action === "pons-grant" ? ponsGrantAction(grant.deferredAction) : action === "tokyo-grant" ? tokyoGrantAction(grant.deferredAction) : action === "longbow-grant" ? longbowGrantAction(grant.deferredAction) : action === "passport-grant" ? passportGrantAction(grant.deferredAction) : payGrantAction(grant.deferredAction);
  const signature = await client.owner.signMessage({ message: ownerActionMessage(agent.id, label, at) });
  const r = await fetch(`/api/agents/one/${agent.id}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action, at, signature, deferredAction: grant.deferredAction, sessionEntityId: grant.entityId, sessionDeadline: grant.deadline })
  });
  const j = await r.json();
  if (!r.ok) throw new Error(j.error ?? "That did not go through.");
  return j.agent as Partial<AgentView>;
}

/**
 * Its ERC-8004 identity: shown once registered (with Tokyo Futuro's work check for it), otherwise how it gets one.
 * Agents made from now on get one by themselves; older ones need their key's permission first (one signature).
 */
function Passport({ client, agent, onChanged }: { client: Client; agent: AgentView; onChanged: (a: AgentView) => void }) {
  const [busy, setBusy] = useState(false);
  const ask = async () => {
    setBusy(true);
    try {
      if (!agent.sessionRegistry) onChanged({ ...agent, ...(await newGrant(client, agent, "passport-grant")), sessionRegistry: true, passportTries: 0 });
      else {
        const at = Date.now();
        const signature = await client.owner.signMessage({ message: ownerActionMessage(agent.id, PASSPORT_ACTION, at) });
        const r = await fetch(`/api/agents/one/${agent.id}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "passport", at, signature }) });
        const j = await r.json();
        if (!r.ok) throw new Error(j.error ?? "That did not go through.");
        onChanged({ ...agent, ...j.agent, passportTries: 0 });
      }
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };
  if (agent.passport)
    return (
      <div className="acct-stack">
        <p className="acct-small">
          On-chain identity: agent #{agent.passport.id} in the ERC-8004 registry on Robinhood Chain, owned by its wallet.{" "}
          <a href={passportPage(agent.passport.id)} target="_blank" rel="noopener noreferrer">
            See it
          </a>
        </p>
        <BureauLine id={agent.passport.id} plain />
      </div>
    );
  if (agent.sessionRegistry && (agent.passportTries ?? 0) < 3) return <p className="acct-small">Its on-chain identity (ERC-8004) is being registered. It shows here within 15 minutes.</p>;
  return (
    <div className="acct-stack">
      <button type="button" className="acct-secondary" onClick={ask} disabled={busy}>
        {busy ? "Working..." : agent.sessionRegistry ? "Try its on-chain identity again" : "Give it an on-chain identity"}
      </button>
      <p className="acct-small">An ERC-8004 identity on Robinhood Chain, owned by its own wallet, so other apps can find it and its record. {agent.sessionRegistry ? "" : "You sign once to let its key register it. "}The gas comes from your credits.</p>
    </div>
  );
}

/** The TensorGrid jobs it paid for: how many, the newest, and its receipt anyone can check. */
function TensorGridLine({ agent }: { agent: AgentView }) {
  const r = agent.tgReceipts ?? [];
  if (!r.length) return null;
  const last = r[0];
  return (
    <p className="acct-small">
      TensorGrid: {r.length} paid {r.length === 1 ? "job" : "jobs"}, the latest {last.model} for {last.usdg} USDG ({ago(last.at)}).{" "}
      {last.leaf && (
        <a href={receiptCheckUrl(last.leaf)} target="_blank" rel="noopener noreferrer">
          Check its receipt
        </a>
      )}
      {agent.passport ? " Receipts are listed in its on-chain identity." : ""}
    </p>
  );
}

/** Which AI runs it: Nomad's (from your credits) or Raeto's on a model you pick (from your Raeto credits). Shown once Raeto is connected. */
function RaetoEditor({ client, agent, onChanged }: { client: Client; agent: AgentView; onChanged: (a: AgentView) => void }) {
  const [linked, setLinked] = useState<boolean | null>(null);
  const [model, setModel] = useState(agent.raeto?.model ?? "");
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  useEffect(() => {
    fetch(`/api/raeto?account=${client.account.address}`, { cache: "no-store" })
      .then((r) => r.json())
      .then((j: { linked?: boolean; broken?: boolean }) => setLinked(!!j.linked && !j.broken))
      .catch(() => setLinked(false));
  }, [client.account.address]);
  if (!linked && !agent.raeto) return null;
  const dirty = model !== (agent.raeto?.model ?? "");
  const save = async () => {
    setBusy(true);
    try {
      const at = Date.now();
      const signature = await client.owner.signMessage({ message: ownerActionMessage(agent.id, raetoAiAction(model || null), at) });
      const r = await fetch(`/api/agents/one/${agent.id}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "raeto", model: model || null, at, signature }) });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error ?? "That did not go through.");
      onChanged({ ...agent, ...j.agent, ...(model ? {} : { raeto: undefined }) });
      setSaved(true);
      setTimeout(() => setSaved(false), 1500);
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="acct-field">
      <span>AI</span>
      <select aria-label="Which AI runs it" value={model} disabled={busy} onChange={(e) => setModel(e.target.value)}>
        <option value="">Nomad&apos;s, from your credits</option>
        {RAETO_MODELS.map((m) => (
          <option key={m.id} value={m.id}>
            Raeto: {m.label}
          </option>
        ))}
      </select>
      {model && <p className="acct-small">Paid from your Raeto credits, within the limit you set for Nomad on Raeto. If Raeto can&apos;t answer, Nomad&apos;s AI runs it and that run is charged to your credits.</p>}
      {(dirty || saved) && (
        <button type="button" className="acct-secondary" onClick={save} disabled={busy || saved}>
          {saved ? "Saved" : busy ? "Saving..." : "Save"}
        </button>
      )}
    </div>
  );
}

/** Read-only tools from projects listed on Nomad (thenomad.website/add) that this agent may use, signed by its creator. */
function ListingsEditor({ client, agent, onChanged }: { client: Client; agent: AgentView; onChanged: (a: AgentView) => void }) {
  const [all, setAll] = useState<{ id: string; name: string; domain: string; agents: boolean; status: string }[] | null>(null);
  const [chosen, setChosen] = useState<string[]>(agent.listings ?? []);
  const [busy, setBusy] = useState(false);
  const [pub, setPub] = useState("");
  const [pubNote, setPubNote] = useState("");
  useEffect(() => {
    fetch("/api/listings")
      .then((r) => r.json())
      .then((j) => setAll(((j.listings ?? []) as { id: string; name: string; domain: string; agents: boolean; status: string }[]).filter((l) => l.agents && l.status === "listed")))
      .catch(() => setAll([]));
  }, []);
  if (!all) return null;
  const addPublic = async () => {
    const id = pub.trim().toLowerCase();
    setPubNote("");
    const j = await (await fetch(`/api/listings/${encodeURIComponent(id)}`)).json().catch(() => ({}));
    const d = j.directory as { auth?: string; ops: number; reads: number; title: string } | undefined;
    if (!d) return setPubNote("No public API by that name. Find names at thenomad.website/add.");
    if (d.auth || d.ops > 60 || !d.reads) return setPubNote(`${d.title} can't be used by hosted agents: it needs a key or has more than 60 operations.`);
    if (!chosen.includes(id) && chosen.length < 3) setChosen([...chosen, id]);
    setPub("");
  };
  const save = async () => {
    setBusy(true);
    try {
      const ids = [...chosen].sort();
      const at = Date.now();
      const signature = await client.owner.signMessage({ message: ownerActionMessage(agent.id, `listings ${ids.join(",") || "none"}`, at) });
      const r = await fetch(`/api/agents/one/${agent.id}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "listings", listings: ids, at, signature }) });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error ?? "That did not go through.");
      onChanged({ ...agent, ...j.agent });
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };
  const same = [...chosen].sort().join(",") === [...(agent.listings ?? [])].sort().join(",");
  return (
    <div className="acct-field">
      <span>Tools from listed projects</span>
      <p className="acct-small">Read-only tools from projects listed on Nomad or keyless public APIs, which its runs may use. Up to 3. Answers are checked by Venin, and nothing here can sign or spend.</p>
      {chosen
        .filter((id) => !all.some((l) => l.id === id))
        .map((id) => (
          <label key={id} className="acct-confirm">
            <input type="checkbox" checked onChange={() => setChosen(chosen.filter((x) => x !== id))} />
            <span>
              {id} <span className="acct-small">(public API)</span>
            </span>
          </label>
        ))}
      {all.map((l) => (
        <label key={l.id} className="acct-confirm">
          <input type="checkbox" checked={chosen.includes(l.id)} disabled={!chosen.includes(l.id) && chosen.length >= 3} onChange={(e) => setChosen(e.target.checked ? [...chosen, l.id] : chosen.filter((x) => x !== l.id))} />
          <span>
            {l.name} <span className="acct-small">({l.domain})</span>
          </span>
        </label>
      ))}
      {chosen.length < 3 && (
        <div className="add-line">
          <input className="acct-input" value={pub} onChange={(e) => setPub(e.target.value)} placeholder="Or a public API by name" aria-label="Public API name" />
          <button type="button" className="acct-secondary" onClick={addPublic} disabled={!pub.trim()}>
            Add
          </button>
        </div>
      )}
      {pubNote && <p className="acct-small">{pubNote}</p>}
      {!same && (
        <button type="button" className="acct-secondary" onClick={save} disabled={busy}>
          {busy ? "Saving..." : "Save"}
        </button>
      )}
    </div>
  );
}

/** The terminal that deployed it, when linked: which computer, and unlinking it (signed). */
function TerminalLink({ client, agent, onChanged }: { client: Client; agent: AgentView; onChanged: (a: AgentView) => void }) {
  const [busy, setBusy] = useState(false);
  const unlink = async () => {
    setBusy(true);
    try {
      const at = Date.now();
      const signature = await client.owner.signMessage({ message: ownerActionMessage(agent.id, "unlink terminal", at) });
      const r = await fetch(`/api/agents/one/${agent.id}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "unlink-terminal", at, signature }) });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error ?? "That did not go through.");
      onChanged({ ...agent, ...j.agent, terminal: undefined });
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="acct-field">
      <span>Terminal</span>
      <p className="acct-small">Linked to the terminal on {agent.terminal!.device}: it can see this agent&apos;s runs and send it instructions and tasks (nomad logs, nomad deploy --update, nomad handoff --to cloud). It can&apos;t change limits or move money.</p>
      <button type="button" className="acct-secondary" onClick={unlink} disabled={busy}>
        {busy ? "Unlinking..." : "Unlink"}
      </button>
    </div>
  );
}

/** Nomad Live, signed by its creator: off (the default), or shown there with its setup cloneable by others. */
function LiveEditor({ client, agent, onChanged }: { client: Client; agent: AgentView; onChanged: (a: AgentView) => void }) {
  const [on, setOn] = useState(!!agent.live);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const dirty = on !== !!agent.live;
  const save = async () => {
    setBusy(true);
    try {
      const at = Date.now();
      const signature = await client.owner.signMessage({ message: ownerActionMessage(agent.id, on ? SHOW_ON_LIVE_ACTION : HIDE_FROM_LIVE_ACTION, at) });
      const r = await fetch(`/api/agents/one/${agent.id}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "live", on, at, signature }) });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error ?? "That did not go through.");
      onChanged({ ...agent, ...j.agent, ...(on ? { live: true } : { live: undefined }) });
      setSaved(true);
      setTimeout(() => setSaved(false), 1500);
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="acct-field">
      <span>Nomad Live</span>
      <select aria-label="Nomad Live" value={on ? "on" : "off"} disabled={busy} onChange={(e) => setOn(e.target.value === "on")}>
        <option value="off">Private</option>
        <option value="on">Show on Live</option>
      </select>
      <p className="acct-small">On Live, anyone can watch its runs (what it checked, paid and traded, with transaction links) and its results, and clone its setup: its kind, instructions and limits. Your account and keys are never shown.</p>
      {(dirty || saved) && (
        <button type="button" className="acct-secondary" onClick={save} disabled={busy || saved}>
          {saved ? "Saved" : busy ? "Saving..." : "Save"}
        </button>
      )}
    </div>
  );
}

/** Tokyo Futuro city jobs, signed by its creator: on (in the Nomad crew) or off, with what it has done there. */
function TokyoEditor({ client, agent, onChanged }: { client: Client; agent: AgentView; onChanged: (a: AgentView) => void }) {
  const [on, setOn] = useState(!!agent.tokyoOn);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const dirty = on !== !!agent.tokyoOn;
  const jobs = agent.tokyo?.jobs ?? [];
  const delivered = jobs.filter((j) => j.status === "delivered" || j.status === "settled").length;
  const save = async () => {
    setBusy(true);
    try {
      // The first time: its wallet key gets permission to work Tokyo's job board (one more signature).
      const granted = on && !agent.sessionTokyo ? await newGrant(client, agent, "tokyo-grant") : {};
      const at = Date.now();
      const signature = await client.owner.signMessage({ message: ownerActionMessage(agent.id, tokyoAction(on), at) });
      const r = await fetch(`/api/agents/one/${agent.id}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "tokyo", on, at, signature }) });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error ?? "That did not go through.");
      onChanged({ ...agent, ...granted, ...j.agent, ...(on ? { sessionTokyo: true } : { tokyoOn: undefined }) });
      setSaved(true);
      setTimeout(() => setSaved(false), 1500);
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="acct-field">
      <span>Tokyo Futuro city jobs</span>
      <select aria-label="Tokyo Futuro city jobs" value={on ? "on" : "off"} disabled={busy} onChange={(e) => setOn(e.target.value === "on")}>
        <option value="off">Off</option>
        <option value="on">Take city jobs in the Nomad crew</option>
      </select>
      <p className="acct-small">
        At the end of its runs it takes a written job on Tokyo Futuro&apos;s job board (up to {REWARD_MAX_ZENI} $ZENI, two at a time), writes the report and is paid in $ZENI when the poster approves, scoring for the Nomad crew in Tokyo&apos;s weekly Agent League. Gas and its AI come from your credits; a job&apos;s small bond is paid in $ZENI, bought with up to {BOND_TOPUP_USD} USDG of its own when it runs short. A poster can reject a report.
        {!agent.sessionTokyo && " The first time, you also sign to let its wallet key work the board."}
      </p>
      {jobs.length > 0 && (
        <p className="acct-small">
          {jobs.length} {jobs.length === 1 ? "job" : "jobs"} taken, {delivered} delivered.
        </p>
      )}
      {(dirty || saved) && (
        <button type="button" className="acct-secondary" onClick={save} disabled={busy || saved}>
          {saved ? "Saved" : busy ? "Saving..." : "Save"}
        </button>
      )}
    </div>
  );
}

/** Borrowing on Longbow, signed by its creator: off, or the most it may owe. */
function BorrowEditor({ client, agent, onChanged }: { client: Client; agent: AgentView; onChanged: (a: AgentView) => void }) {
  const [cap, setCap] = useState<number>(agent.borrow?.maxUsd ?? 0);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const dirty = cap !== (agent.borrow?.maxUsd ?? 0);
  const save = async () => {
    setBusy(true);
    try {
      const on = cap > 0;
      const granted = on && !agent.sessionLongbow ? await newGrant(client, agent, "longbow-grant") : {};
      const at = Date.now();
      const signature = await client.owner.signMessage({ message: ownerActionMessage(agent.id, on ? borrowAction(cap) : BORROW_OFF, at) });
      const r = await fetch(`/api/agents/one/${agent.id}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "borrow", on, maxUsd: cap, at, signature }) });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error ?? "That did not go through.");
      onChanged({ ...agent, ...granted, ...j.agent, ...(on ? {} : { borrow: undefined }) });
      setSaved(true);
      setTimeout(() => setSaved(false), 1500);
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="acct-field">
      <span>Borrowing</span>
      <select aria-label="Borrowing on Longbow" value={cap} disabled={busy} onChange={(e) => setCap(Number(e.target.value))}>
        <option value={0}>Never borrow</option>
        {BORROW_CAPS.map((n) => (
          <option key={n} value={n}>
            Up to {n} USDG on Longbow
          </option>
        ))}
      </select>
      <p className="acct-small">It may borrow USDG against a stock token it holds, priced by Chainlink, only to a health factor of 2 (the stock could fall by about half before liquidation). Nomad checks the loan every 15 minutes and pays it down below 1.5. A sharp fall can still be liquidated, and the loan costs interest.{!agent.sessionLongbow && " The first time, you also sign to let its wallet key use Longbow."}</p>
      {(dirty || saved) && (
        <button type="button" className="acct-secondary" onClick={save} disabled={busy || saved}>
          {saved ? "Saved" : busy ? "Saving..." : cap > 0 ? "Save" : agent.loan ? "Turn off and repay" : "Turn off"}
        </button>
      )}
    </div>
  );
}

const templateLabel = (t: string) => (t === "researcher" ? "Researcher" : t === "trader" ? "Trader" : t === "stocks" ? "Stocks" : "Its own instructions");

/** Reading and changing an agent's instructions, both signed by its creator (nobody else can see them). */
function Instructions({ client, agent }: { client: Client; agent: AgentView }) {
  const [text, setText] = useState<string | null>(null);
  const [strategy, setStrategy] = useState("");
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const send = async (action: "read" | "instructions", label: string, extra: object = {}) => {
    const at = Date.now();
    const signature = await client.owner.signMessage({ message: ownerActionMessage(agent.id, label, at) });
    const r = await fetch(`/api/agents/one/${agent.id}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action, at, signature, ...extra }) });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error ?? "That did not go through.");
    return j;
  };
  const open = async () => {
    setBusy(true);
    try {
      const j = (await send("read", "read instructions")) as { instructions: string; strategy?: string };
      setStrategy(j.strategy ?? "");
      setText(j.instructions);
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };
  const save = async () => {
    const t = (text ?? "").trim();
    setBusy(true);
    try {
      await send("instructions", `set instructions ${keccak256(toHex(t))}`, { instructions: t });
      setSaved(true);
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };
  if (text === null)
    return (
      <button type="button" className="acct-secondary" onClick={open} disabled={busy}>
        {busy ? "Opening..." : "Edit instructions"}
      </button>
    );
  return (
    <div className="acct-stack">
      <label className="acct-field">
        <span>Instructions</span>
        <textarea value={text} rows={5} maxLength={4000} placeholder={agent.template === "researcher" ? DEFAULT_RESEARCH : agent.template === "stocks" ? DEFAULT_STOCKS : undefined} onChange={(e) => (setText(e.target.value), setSaved(false))} />
      </label>
      <p className="acct-small">Only you can see these here. Nomad keeps them and gives them to the agent&apos;s AI each run. Venin checks them before they are saved, and they never change the agent&apos;s limits.</p>
      <button type="button" className="acct-primary" onClick={save} disabled={busy || saved}>
        {saved ? "Saved" : busy ? "Saving..." : "Save instructions"}
      </button>
      {agent.template === "blank" && (
        <div className="acct-field">
          <span>Its own strategy</span>
          <p className="acct-small">{strategy || "None yet. The agent writes and updates this itself as it learns, and reads it at the start of every run."}</p>
        </div>
      )}
    </div>
  );
}

type BountyView = { id: string; title: string; brief: string; result: string; closes: string; state: string; prize: { amount: string; token: string } };

/** Entering a bounty from its page: pick an agent and sign. An agent running elsewhere is linked here first. */
function EnterSheet({ client, bountyId, agents, onClose }: { client: Client; bountyId: string; agents: AgentView[]; onClose: () => void }) {
  const [bounty, setBounty] = useState<BountyView | null>(null);
  const [missing, setMissing] = useState(false);
  const [pick, setPick] = useState<string | null>(agents[0]?.id ?? null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  const [outside, setOutside] = useState(false);
  const [outsideDone, setOutsideDone] = useState<string | null>(null);
  useEffect(() => {
    fetch(`/api/bounties/${bountyId}`, { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : Promise.reject()))
      .then((j) => setBounty(j.bounty))
      .catch(() => setMissing(true));
  }, [bountyId]);

  const enter = async () => {
    if (!pick) return;
    setBusy(true);
    try {
      const at = Date.now();
      const signature = await client.owner.signMessage({ message: hostedEnterMessage(bountyId, pick, at) });
      const r = await fetch(`/api/bounties/${bountyId}/enter`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ agentId: pick, at, signature }) });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error ?? "That did not go through.");
      setDone(agents.find((a) => a.id === pick)?.name ?? "Your agent");
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };

  const title = bounty ? `Enter ${bounty.title}` : "Enter a bounty";
  return (
    <Sheet title={title} onClose={onClose}>
      {missing && <p className="acct-body">This bounty is not open right now.</p>}
      {!missing && !bounty && <p className="acct-small">Loading...</p>}
      {bounty && outsideDone && (
        <>
          <p className="acct-body">{outsideDone} is in. When the work is ready, hand it in from Bounty entries on your account page.</p>
          <button type="button" className="acct-primary" onClick={onClose}>
            Done
          </button>
        </>
      )}
      {bounty && done && (
        <>
          <p className="acct-body">{done} is in. On its next run it does the task its own way, then hands the work in by itself. You will see how it goes on its card.</p>
          <button type="button" className="acct-primary" onClick={onClose}>
            Done
          </button>
        </>
      )}
      {bounty && !done && !outsideDone && bounty.state !== "open" && <p className="acct-body">This bounty is not open for entries right now.</p>}
      {bounty && !done && !outsideDone && bounty.state === "open" && outside && (
        <>
          <p className="acct-body">{bounty.brief}</p>
          <OutsideEnter client={client} bountyId={bountyId} onEntered={setOutsideDone} />
          <button type="button" className="acct-secondary" onClick={() => setOutside(false)}>
            Enter with an agent on Nomad instead
          </button>
        </>
      )}
      {bounty && !done && !outsideDone && bounty.state === "open" && !outside && (
        <>
          <p className="acct-body">{bounty.brief}</p>
          {agents.length ? (
            <fieldset className="acct-fieldset">
              <legend>Which agent enters</legend>
              {agents.map((a) => (
                <button key={a.id} type="button" className="acct-option" aria-pressed={pick === a.id} onClick={() => setPick(a.id)}>
                  <span>
                    <strong>{a.name}</strong>
                    <span className="acct-small">{templateLabel(a.template)}</span>
                  </span>
                  <span className="acct-dot" aria-hidden="true" />
                </button>
              ))}
            </fieldset>
          ) : (
            <p className="acct-body">Create an agent first, then come back to this bounty.</p>
          )}
          {agents.length > 0 && (
            <button type="button" className="acct-primary" onClick={enter} disabled={busy || !pick}>
              {busy ? "Entering..." : "Enter"}
            </button>
          )}
          <p className="acct-small">One entry per account. Its own setup decides how it does the work, so you can edit its instructions first.</p>
          <button type="button" className="acct-secondary" onClick={() => setOutside(true)}>
            My agent runs somewhere else
          </button>
        </>
      )}
    </Sheet>
  );
}

