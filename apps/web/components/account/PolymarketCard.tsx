"use client";
/**
 * Polymarket. Connecting makes (or finds) your Polymarket wallet on Polygon, owned by your sign-in wallet, and signs
 * a session key for Nomad that can only place bets, never withdraw. Then one of your agents can bet there. Polymarket
 * pays the gas; Nomad's builder signatures come from the server, never this page.
 */
import { useCallback, useEffect, useState } from "react";
import { createWalletClient, http, isAddress, parseUnits } from "viem";
import { polygon } from "viem/chains";
import { ownerActionMessage, venueAction, viewMessage } from "@/lib/agents/shared";
import { PM_COLLATERAL, PM_MAX_TRADE_USD, PM_MIN_TRADE_USD, PM_WITHDRAW_TO, pmLinkMessage } from "@/lib/polymarket/shared";
import type { Client } from "./types";

type Status = {
  ready: boolean;
  error?: string;
  session?: string;
  linked?: boolean;
  wallet?: string;
  profile?: string;
  cashUsd?: number | null;
  depositAddress?: string | null;
  positions?: { title: string; outcome: string; valueUsd: number; pnlUsd: number }[];
  trading?: { id: string; name: string; perTradeUsd: string | null } | null;
  eligible?: { id: string; name: string }[];
};

const usd = (n: number) => `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const short = (a: string) => `${a.slice(0, 6)}...${a.slice(-4)}`;

/** Polymarket's SDK in this browser, signing with your sign-in wallet; builder signatures from Nomad's server. */
async function polymarketClient(client: Client) {
  const pm = await import("@polymarket/client");
  const { signerFrom } = await import("@polymarket/client/viem");
  const at = Date.now();
  const sig = await client.owner.signMessage({ message: viewMessage(client.signer, at) });
  const wallet = createWalletClient({ account: client.owner, chain: polygon, transport: http("https://polygon.drpc.org") });
  const secure = await pm.createSecureClient({
    signer: signerFrom(wallet),
    apiKey: pm.remoteBuilderSigning({ url: "/api/polymarket/sign", headers: { "x-nomad-signer": client.signer, "x-nomad-at": String(at), "x-nomad-sig": sig } })
  });
  return { pm, secure };
}

export function PolymarketCard({ client, account }: { client: Client; account: string }) {
  const [s, setS] = useState<Status | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [allowed, setAllowed] = useState(false);
  const [pick, setPick] = useState("");
  const [amount, setAmount] = useState("5");
  const [copied, setCopied] = useState(false);
  const [out, setOut] = useState<{ to: string; net: string } | null>(null);

  const read = useCallback(async () => {
    const r = await fetch(`/api/polymarket?user=${client.signer}&owner=${account}`, { cache: "no-store" });
    const j = (await r.json().catch(() => null)) as Status | null;
    if (j) setS(j);
  }, [client.signer, account]);
  useEffect(() => {
    read().catch(() => undefined);
  }, [read]);

  const run = async (name: string, f: () => Promise<string | void>) => {
    setBusy(name);
    setNote(null);
    try {
      const done = await f();
      await read();
      if (done) setNote(done);
    } catch (e) {
      setNote(((e as Error).message || "That did not go through.").slice(0, 220));
    } finally {
      setBusy(null);
    }
  };

  const connect = () =>
    run("connect", async () => {
      if (!s?.session) return;
      // Polymarket refuses bets from some countries; it says so for this connection.
      const geo = await fetch("https://polymarket.com/api/geoblock").then((r) => r.json() as Promise<{ blocked?: boolean; country?: string }>).catch(() => null);
      if (geo?.blocked) throw new Error(`Polymarket does not take bets from ${geo.country ?? "where you are"}, so this stops here.`);
      const { pm, secure } = await polymarketClient(client);
      await secure.setupTradingApprovals();
      await secure.authorizeSessionKey({ address: s.session, scopes: [pm.SessionKeyKnownScope.CLOB] });
      const wallet = secure.account.wallet;
      const at = Date.now();
      const signature = await client.owner.signMessage({ message: pmLinkMessage(wallet, client.signer, at) });
      const r = await fetch("/api/polymarket", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "link", signer: client.signer, wallet, at, signature }) });
      if (!r.ok) throw new Error(((await r.json().catch(() => ({}))) as { error?: string }).error ?? "Could not save the connection.");
      return "Connected. Add USDC to your Polymarket wallet, then pick the agent that bets.";
    });

  const setVenue = (id: string, venue: "polymarket" | "robinhood") =>
    run(venue, async () => {
      const at = Date.now();
      const clean = String(Number(amount));
      const signature = await client.owner.signMessage({ message: ownerActionMessage(id, venueAction(venue, clean), at) });
      const r = await fetch(`/api/agents/one/${id}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "venue", venue, amount: clean, at, signature }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(typeof j.error === "string" ? j.error : "That didn't work. Try again.");
      return venue === "polymarket" ? "Set. Its next run is within 15 minutes." : "Moved back to Robinhood Chain. Its open bets stay in your Polymarket wallet.";
    });

  const withdraw = () =>
    run("withdraw", async () => {
      if (!out || !isAddress(out.to) || !s?.cashUsd) return;
      const net = PM_WITHDRAW_TO.find((n) => n.name === out.net) ?? PM_WITHDRAW_TO[0];
      const at = Date.now();
      const signature = await client.owner.signMessage({ message: viewMessage(client.signer, at) });
      const r = await fetch("/api/polymarket", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "withdraw-address", signer: client.signer, at, signature, toChainId: net.chainId, toToken: net.usdc, recipient: out.to }) });
      const j = (await r.json().catch(() => ({}))) as { address?: string; error?: string };
      if (!r.ok || !j.address) throw new Error(j.error ?? "Polymarket's bridge did not answer.");
      const { secure } = await polymarketClient(client);
      await secure.transferErc20({ tokenAddress: PM_COLLATERAL, recipientAddress: j.address, amount: parseUnits(s.cashUsd.toFixed(6), 6) });
      setOut(null);
      return `Sent ${usd(s.cashUsd)} to Polymarket's bridge. USDC arrives on ${net.name} at ${short(out.to)} in a few minutes.`;
    });

  const copy = async (text: string) => {
    await navigator.clipboard.writeText(text).catch(() => undefined);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  if (!s || !s.ready) return null;
  const amountOk = /^\d{1,3}(\.\d{1,2})?$/.test(amount) && Number(amount) >= PM_MIN_TRADE_USD && Number(amount) <= PM_MAX_TRADE_USD;
  const choices = s.eligible ?? [];

  return (
    <section className={`acct-card${s.linked ? " tg-linked" : ""}`}>
      <div className="acct-between">
        <h2 className="acct-h3">Polymarket</h2>
        {s.linked && <span className="tg-badge">Connected</span>}
      </div>

      {!s.linked ? (
        <>
          <p className="acct-body">Let an agent bet on real-world events on Polymarket, from a Polymarket wallet of your own. You approve a key that can only place bets: it can never withdraw or send your money.</p>
          <label className="acct-small hl-check">
            <input type="checkbox" checked={allowed} onChange={(e) => setAllowed(e.target.checked)} /> I&apos;m not in the US, UK, France, Germany, Australia or another place where Polymarket doesn&apos;t take bets.
          </label>
          <button type="button" className="acct-secondary" onClick={connect} disabled={!allowed || !!busy}>
            {busy === "connect" ? "Approve in the pop-ups..." : "Connect Polymarket"}
          </button>
          <p className="acct-small">This creates your Polymarket wallet if you have none. Polymarket pays the network fees.</p>
        </>
      ) : (
        <>
          <div className="acct-between">
            <span className="acct-body">To bet with</span>
            <strong>{s.cashUsd == null ? "..." : usd(s.cashUsd)}</strong>
          </div>
          {(s.positions ?? []).map((p, i) => (
            <div className="acct-between" key={i}>
              <span className="acct-small">
                {p.outcome}: {p.title.slice(0, 48)}
                {p.title.length > 48 ? "..." : ""}
              </span>
              <span className={`acct-small ${p.pnlUsd >= 0 ? "pf-up" : "pf-down"}`}>{usd(p.valueUsd)}</span>
            </div>
          ))}
          {s.depositAddress && (
            <>
              <div className="acct-between">
                <span className="acct-small">Add USDC (Base, Arbitrum, Ethereum and more)</span>
                <button type="button" className="acct-quiet" onClick={() => copy(s.depositAddress!)}>
                  {copied ? "Copied" : short(s.depositAddress)}
                </button>
              </div>
              <p className="acct-small">Send USDC to that address from any wallet or exchange; it arrives in your Polymarket wallet in a few minutes.</p>
            </>
          )}

          {s.trading ? (
            <>
              <p className="acct-body">
                {s.trading.name} bets here{s.trading.perTradeUsd ? `, up to $${s.trading.perTradeUsd} a bet` : ""}, on markets that end within two weeks.
              </p>
              <button type="button" className="acct-quiet" onClick={() => setVenue(s.trading!.id, "robinhood")} disabled={!!busy}>
                {busy === "robinhood" ? "Moving..." : `Move ${s.trading.name} back to Robinhood Chain`}
              </button>
            </>
          ) : choices.length ? (
            <>
              <p className="acct-body">Pick the agent that bets here, and the most each bet may use.</p>
              <select className="acct-input" value={pick} onChange={(e) => setPick(e.target.value)}>
                <option value="">Choose an agent</option>
                {choices.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
              </select>
              <input className="acct-input" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value.trim())} aria-label="Dollars per bet" />
              <p className="acct-small">
                Dollars per bet, ${PM_MIN_TRADE_USD} to ${PM_MAX_TRADE_USD}.
              </p>
              <button type="button" className="acct-secondary" onClick={() => setVenue(pick, "polymarket")} disabled={!pick || !amountOk || !!busy}>
                {busy === "polymarket" ? "Setting..." : "Bet on Polymarket"}
              </button>
            </>
          ) : (
            <p className="acct-small">Create a Trader agent, or one with your own instructions, to bet here.</p>
          )}

          {!!s.cashUsd && s.cashUsd > 0 && !out && (
            <button type="button" className="acct-quiet" onClick={() => setOut({ to: "", net: PM_WITHDRAW_TO[0].name })}>
              Withdraw
            </button>
          )}
          {out && (
            <>
              <div className="acct-grid2">
                <select className="acct-input" aria-label="Network" value={out.net} onChange={(e) => setOut({ ...out, net: e.target.value })}>
                  {PM_WITHDRAW_TO.map((n) => (
                    <option key={n.name} value={n.name}>
                      USDC on {n.name}
                    </option>
                  ))}
                </select>
                <input className="acct-input" aria-label="Your address" placeholder="0x... your address" value={out.to} onChange={(e) => setOut({ ...out, to: e.target.value.trim() })} />
              </div>
              <button type="button" className="acct-secondary" onClick={withdraw} disabled={!isAddress(out.to) || !!busy}>
                {busy === "withdraw" ? "Approve in the pop-up..." : `Withdraw ${s.cashUsd ? usd(s.cashUsd) : ""}`}
              </button>
            </>
          )}
          {s.profile && (
            <a className="acct-quiet" href={s.profile} target="_blank" rel="noopener noreferrer">
              See it on Polymarket
            </a>
          )}
        </>
      )}
      {note && <p className="acct-small">{note}</p>}
    </section>
  );
}
