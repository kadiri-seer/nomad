"use client";
/**
 * Hyperliquid. Your Hyperliquid account is your sign-in wallet's address and your money stays in it. Connecting signs
 * two approvals that go straight to Hyperliquid: a trade-only key for Nomad (it can open and close positions, never
 * withdraw or send) and Nomad's builder fee. Then one of your agents can trade perpetuals there.
 */
import { useCallback, useEffect, useState } from "react";
import { ownerActionMessage, venueAction, HL_MIN_PER_TRADE, HL_MAX_PER_TRADE } from "@/lib/agents/shared";
import type { Client } from "./types";

type Position = { coin: string; size: number; entryPx: number; unrealizedPnl: number };
type Status = {
  ready: boolean;
  error?: string;
  user?: string;
  agent?: string;
  agentName?: string;
  builder?: string;
  feeRate?: string;
  linked?: boolean;
  builderApproved?: boolean;
  builderActive?: boolean;
  accountValue?: number;
  withdrawable?: number;
  positions?: Position[];
  explorer?: string;
  trading?: { id: string; name: string; perTradeUsd: string | null } | null;
  eligible?: { id: string; name: string }[];
};

const usd = (n: number) => `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const short = (a: string) => `${a.slice(0, 6)}...${a.slice(-4)}`;

export function HyperliquidCard({ client, account }: { client: Client; account: string }) {
  const [s, setS] = useState<Status | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [allowed, setAllowed] = useState(false);
  const [pick, setPick] = useState("");
  const [amount, setAmount] = useState("5");
  const [copied, setCopied] = useState(false);

  const read = useCallback(async () => {
    const r = await fetch(`/api/hyperliquid?user=${client.signer}&owner=${account}`, { cache: "no-store" });
    const j = (await r.json().catch(() => null)) as Status | null;
    if (j) setS(j);
    return j;
  }, [client.signer, account]);
  useEffect(() => {
    read().catch(() => undefined);
  }, [read]);

  const exchange = async () => {
    const { ExchangeClient, HttpTransport } = await import("@nktkas/hyperliquid");
    return new ExchangeClient({ transport: new HttpTransport(), wallet: client.owner, signatureChainId: "0x1237" });
  };

  const connect = async () => {
    if (!s?.agent || !s.builder) return;
    setBusy("connect");
    setNote(null);
    try {
      const ex = await exchange();
      await ex.approveAgent({ agentAddress: s.agent as `0x${string}`, agentName: s.agentName ?? "nomad" }).catch((e: Error) => {
        throw new Error(/does not exist|deposit/i.test(e.message) ? "Hyperliquid has no account at this address yet. Add USDC to it first, then connect." : `Hyperliquid said: ${e.message.slice(0, 160)}`);
      });
      // The fee approval is asked for too; if it doesn't go through, your agent still trades.
      await ex.approveBuilderFee({ maxFeeRate: s.feeRate ?? "0.05%", builder: s.builder as `0x${string}` }).catch(() => undefined);
      await read();
    } catch (e) {
      setNote((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const setVenue = async (id: string, venue: "hyperliquid" | "robinhood") => {
    setBusy(venue);
    setNote(null);
    try {
      const at = Date.now();
      const clean = String(Number(amount));
      const signature = await client.owner.signMessage({ message: ownerActionMessage(id, venueAction(venue, clean), at) });
      const r = await fetch(`/api/agents/one/${id}`, { method: "POST", cache: "no-store", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "venue", venue, amount: clean, at, signature }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(typeof j.error === "string" ? j.error : "That didn't work. Try again.");
      await read();
      setNote(venue === "hyperliquid" ? "Set. Its next run is within 15 minutes." : "Moved back to Robinhood Chain. Close any open position on Hyperliquid yourself if you want out.");
    } catch (e) {
      setNote((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const copy = async () => {
    await navigator.clipboard.writeText(client.signer).catch(() => undefined);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  if (!s || !s.ready) return null;
  const funded = (s.accountValue ?? 0) > 0;
  const amountOk = /^\d{1,3}(\.\d{1,2})?$/.test(amount) && Number(amount) >= HL_MIN_PER_TRADE && Number(amount) <= HL_MAX_PER_TRADE;
  const choices = s.eligible ?? [];

  return (
    <section className={`acct-card${s.linked ? " tg-linked" : ""}`}>
      <div className="acct-between">
        <h2 className="acct-h3">Hyperliquid</h2>
        {s.linked && <span className="tg-badge">Connected</span>}
      </div>

      {s.error && <p className="acct-small">{s.error}</p>}

      {!s.linked ? (
        <>
          <p className="acct-body">Let an agent trade perpetuals on Hyperliquid from your own Hyperliquid account. You approve a trade-only key: it can open and close positions, never withdraw or send your money.</p>
          <div className="acct-between">
            <span className="acct-small">Your Hyperliquid account</span>
            <button type="button" className="acct-quiet" onClick={copy}>
              {copied ? "Copied" : short(client.signer)}
            </button>
          </div>
          {!funded && <p className="acct-small">It is empty. From any Hyperliquid account, send USDC (Perps) to this address. It arrives in seconds.</p>}
          <label className="acct-small hl-check">
            <input type="checkbox" checked={allowed} onChange={(e) => setAllowed(e.target.checked)} /> I&apos;m not in the US, Ontario or a sanctioned country, where Hyperliquid isn&apos;t offered.
          </label>
          <button type="button" className="acct-secondary" onClick={connect} disabled={!allowed || !!busy}>
            {busy === "connect" ? "Approve in the pop-ups..." : "Connect Hyperliquid"}
          </button>
          <p className="acct-small">You sign two approvals: the key, and Nomad&apos;s fee of {s.feeRate ?? "0.05%"} of each trade&apos;s size{s.builderActive ? "" : ", which is not charged yet"}.</p>
        </>
      ) : (
        <>
          <div className="acct-between">
            <span className="acct-body">{short(client.signer)}</span>
            <strong>{usd(s.accountValue ?? 0)}</strong>
          </div>
          {(s.positions ?? []).filter((p) => p.size !== 0).map((p) => (
            <div className="acct-between" key={p.coin}>
              <span className="acct-small">{p.coin} {p.size > 0 ? "long" : "short"}</span>
              <span className="acct-small">{p.unrealizedPnl >= 0 ? "+" : "-"}{usd(Math.abs(p.unrealizedPnl))}</span>
            </div>
          ))}
          {!funded && <p className="acct-small">Add USDC to start: from any Hyperliquid account, send USDC (Perps) to {short(client.signer)}.</p>}

          {s.trading ? (
            <>
              <p className="acct-body">
                {s.trading.name} trades here{s.trading.perTradeUsd ? `, up to $${s.trading.perTradeUsd} a trade` : ""}, at up to 3x with a take-profit and stop-loss on each position.
              </p>
              <button type="button" className="acct-quiet" onClick={() => setVenue(s.trading!.id, "robinhood")} disabled={!!busy}>
                {busy === "robinhood" ? "Moving..." : `Move ${s.trading.name} back to Robinhood Chain`}
              </button>
            </>
          ) : choices.length ? (
            <>
              <p className="acct-body">Pick the agent that trades here, and the most each trade may use.</p>
              <select className="acct-input" value={pick} onChange={(e) => setPick(e.target.value)}>
                <option value="">Choose an agent</option>
                {choices.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
              </select>
              <input className="acct-input" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value.trim())} aria-label="Dollars per trade" />
              <p className="acct-small">Dollars per trade, ${HL_MIN_PER_TRADE} to ${HL_MAX_PER_TRADE}. Hyperliquid&apos;s smallest order is $10, and the agent uses 3x.</p>
              <button type="button" className="acct-secondary" onClick={() => setVenue(pick, "hyperliquid")} disabled={!pick || !amountOk || !!busy}>
                {busy === "hyperliquid" ? "Setting..." : "Trade on Hyperliquid"}
              </button>
            </>
          ) : (
            <p className="acct-small">Create a Trader agent, or one with your own instructions, to trade here.</p>
          )}
          {s.explorer && (
            <a className="acct-quiet" href={s.explorer} target="_blank" rel="noopener noreferrer">
              See it on Hyperliquid
            </a>
          )}
        </>
      )}
      {note && <p className="acct-small">{note}</p>}
    </section>
  );
}
