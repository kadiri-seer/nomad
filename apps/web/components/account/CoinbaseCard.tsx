"use client";
/**
 * Coinbase. The person makes a Coinbase API key with View and Trade only (no Transfer), for a portfolio they fund for
 * their agent, and pastes it here. Nomad checks it with Coinbase, keeps it encrypted and never shows it again. One agent
 * with its own instructions can then trade crypto, US stocks or both there, within the most an order may use and orders
 * a day that the person sets here. Coinbase's own spend limits and automatic stop apply as well.
 */
import { useCallback, useEffect, useState } from "react";
import { ownerActionMessage } from "@/lib/agents/shared";
import { CB_MAX_ORDER_USD, CB_MAX_ORDERS_PER_DAY, CB_MIN_ORDER_USD, CB_STOP_ACTION, cbTradeAction, coinbaseKeyHash, coinbaseMessage, type CbAction, type CbMarket } from "@/lib/coinbase/shared";
import type { Client } from "./types";
import { viewHeaders } from "./viewHeaders";

type Status = {
  ready: boolean;
  linked?: boolean;
  broken?: boolean;
  portfolioType?: string | null;
  trading?: { id: string; name: string; perOrderUsd: string; ordersPerDay: number; markets: CbMarket[] } | null;
  eligible?: { id: string; name: string }[];
};
type View = { balances?: { currency: string; amount: number }[]; fills?: { product?: string; side?: string; size?: string; price?: string; at?: string }[] };

const amountText = (n: number) => n.toLocaleString("en-US", { maximumFractionDigits: 8 });

export function CoinbaseCard({ client, account }: { client: Client; account: string }) {
  const [s, setS] = useState<Status | null>(null);
  const [view, setView] = useState<View | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [keyText, setKeyText] = useState("");
  const [pick, setPick] = useState("");
  const [amount, setAmount] = useState("5");
  const [perDay, setPerDay] = useState(2);
  const [markets, setMarkets] = useState<CbMarket[]>(["crypto"]);

  const read = useCallback(async () => {
    const r = await fetch(`/api/coinbase?account=${account}`, { cache: "no-store", headers: await viewHeaders(client).catch(() => ({}) as Record<string, string>) });
    const j = (await r.json().catch(() => null)) as Status | null;
    if (j) setS(j);
    return j;
  }, [account, client]);
  useEffect(() => {
    read().catch(() => undefined);
  }, [read]);

  const post = async (body: Record<string, unknown>) => {
    const r = await fetch("/api/coinbase", { method: "POST", cache: "no-store", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(typeof j.error === "string" ? j.error : "That didn't work. Try again.");
    return j;
  };
  const signed = async (action: CbAction, extra: Record<string, unknown> = {}, hash = "") => {
    const at = Date.now();
    const signature = await client.owner.signMessage({ message: coinbaseMessage(client.signer, action, at, hash) });
    return post({ signer: client.signer, at, signature, action, ...extra });
  };
  const run = async (key: string, fn: () => Promise<void>) => {
    setBusy(key);
    setNote(null);
    try {
      await fn();
    } catch (e) {
      setNote((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const connect = () =>
    run("connect", async () => {
      const text = keyText.trim();
      // Coinbase's downloaded key file is JSON; otherwise the key name and private key, pasted together.
      const fields = text.startsWith("{")
        ? { file: text }
        : (() => {
            const name = text.match(/organizations\/[^\s"]+\/apiKeys\/[^\s"]+/)?.[0] ?? "";
            const pem = text.match(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]+?-----END [A-Z ]*PRIVATE KEY-----/)?.[0] ?? "";
            return { name, privateKey: pem };
          })();
      await signed("connect", fields, await coinbaseKeyHash(fields));
      setKeyText("");
      await read();
      setNote("Coinbase is connected. Pick the agent that trades it below.");
    });
  const disconnect = () =>
    run("disconnect", async () => {
      await signed("disconnect");
      setView(null);
      await read();
      setNote("Disconnected. Nomad forgot your key, and no agent trades there now. You can also delete the key in Coinbase.");
    });
  const show = () => run("view", async () => setView((await signed("view")) as View));
  const setAgent = (id: string, on: boolean) =>
    run(on ? "on" : "off", async () => {
      const at = Date.now();
      const limits = { perOrderUsd: String(Number(amount)), ordersPerDay: perDay, markets: [...markets].sort() as CbMarket[] };
      const action = on ? cbTradeAction(limits) : CB_STOP_ACTION;
      const signature = await client.owner.signMessage({ message: ownerActionMessage(id, action, at) });
      const r = await fetch(`/api/agents/one/${id}`, { method: "POST", cache: "no-store", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "coinbase", on, ...limits, at, signature }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(typeof j.error === "string" ? j.error : "That didn't work. Try again.");
      await read();
      setNote(on ? "Set. Its next run is within 15 minutes." : "Stopped. Anything it bought stays in your portfolio.");
    });
  const toggle = (m: CbMarket) => setMarkets((x) => (x.includes(m) ? x.filter((y) => y !== m) : [...x, m]));

  if (!s || !s.ready) return null;
  const linked = !!s.linked && !s.broken;
  const amountOk = /^\d{1,3}(\.\d{1,2})?$/.test(amount) && Number(amount) >= CB_MIN_ORDER_USD && Number(amount) <= CB_MAX_ORDER_USD;
  const choices = s.eligible ?? [];

  return (
    <section id="coinbase" className={`acct-card${linked ? " tg-linked" : ""}`}>
      <div className="acct-between">
        <h2 className="acct-h3">Coinbase</h2>
        {linked && <span className="tg-badge">Connected</span>}
      </div>

      {!linked ? (
        <>
          <p className="acct-body">Let one of your agents trade crypto and US stocks in your Coinbase account, inside a portfolio you fund for it. No futures or leverage.</p>
          {s.broken && <p className="acct-small">Coinbase refused your last key. Connect a new one to keep trading.</p>}
          <ol className="acct-list">
            <li>In Coinbase Advanced, make a new portfolio and move in only what your agent may use.</li>
            <li>At portal.cdp.coinbase.com, create an API key for that portfolio: ECDSA, with View and Trade, and Transfer off.</li>
            <li>Paste the key file, or the key name and private key, below.</li>
          </ol>
          <textarea className="acct-input" rows={4} value={keyText} onChange={(e) => setKeyText(e.target.value)} placeholder="Key file, or key name and private key" aria-label="Coinbase API key" autoComplete="off" spellCheck={false} />
          <button type="button" className="acct-secondary" onClick={connect} disabled={!!busy || keyText.trim().length < 40}>
            {busy === "connect" ? "Checking with Coinbase..." : s.broken ? "Connect a new key" : "Connect Coinbase"}
          </button>
          <p className="acct-small">Nomad accepts only keys that can&apos;t move money out, keeps yours encrypted and never shows it again. Set spend limits for agents in Coinbase too, at coinbase.com/settings/agents.</p>
        </>
      ) : (
        <>
          {s.portfolioType === "DEFAULT" && <p className="acct-small">This key trades your main portfolio. A separate portfolio for your agent keeps the rest of your money out of its reach.</p>}
          {view ? (
            <>
              {(view.balances ?? []).length ? (
                (view.balances ?? []).map((b) => (
                  <div className="acct-between" key={b.currency}>
                    <span className="acct-small">{b.currency}</span>
                    <span className="acct-small">{amountText(b.amount)}</span>
                  </div>
                ))
              ) : (
                <p className="acct-small">The portfolio is empty. Move money into it in Coinbase.</p>
              )}
              {(view.fills ?? []).slice(0, 5).map((f, i) => (
                <div className="acct-between" key={i}>
                  <span className="acct-small">
                    {f.side === "BUY" ? "Bought" : "Sold"} {f.product}
                  </span>
                  <span className="acct-small">{f.size}</span>
                </div>
              ))}
            </>
          ) : (
            <button type="button" className="acct-quiet" onClick={show} disabled={!!busy}>
              {busy === "view" ? "Asking Coinbase..." : "Show what's in the portfolio"}
            </button>
          )}

          {s.trading ? (
            <>
              <p className="acct-body">
                {s.trading.name} trades here: {s.trading.markets.join(" and ")}, up to ${s.trading.perOrderUsd} an order, {s.trading.ordersPerDay} order{s.trading.ordersPerDay > 1 ? "s" : ""} a day.
              </p>
              <button type="button" className="acct-quiet" onClick={() => setAgent(s.trading!.id, false)} disabled={!!busy}>
                {busy === "off" ? "Stopping..." : `Stop ${s.trading.name} trading here`}
              </button>
            </>
          ) : choices.length ? (
            <>
              <p className="acct-body">Pick the agent that trades here, what it may trade, the most one order may use, and how many orders a day.</p>
              <select className="acct-input" value={pick} onChange={(e) => setPick(e.target.value)}>
                <option value="">Choose an agent</option>
                {choices.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
              </select>
              <div className="acct-row">
                {(["crypto", "stocks"] as CbMarket[]).map((m) => (
                  <button key={m} type="button" className={markets.includes(m) ? "acct-secondary" : "acct-quiet"} onClick={() => toggle(m)} aria-pressed={markets.includes(m)}>
                    {m === "crypto" ? "Crypto" : "US stocks"}
                  </button>
                ))}
              </div>
              <input className="acct-input" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value.trim())} aria-label="Dollars per order" />
              <p className="acct-small">Dollars per order, ${CB_MIN_ORDER_USD} to ${CB_MAX_ORDER_USD}.</p>
              <select className="acct-input" value={perDay} onChange={(e) => setPerDay(Number(e.target.value))} aria-label="Orders a day">
                {Array.from({ length: CB_MAX_ORDERS_PER_DAY }, (_, i) => i + 1).map((n) => (
                  <option key={n} value={n}>
                    {n} order{n > 1 ? "s" : ""} a day
                  </option>
                ))}
              </select>
              <button type="button" className="acct-secondary" onClick={() => setAgent(pick, true)} disabled={!pick || !amountOk || !markets.length || !!busy}>
                {busy === "on" ? "Setting..." : "Let it trade Coinbase"}
              </button>
              <p className="acct-small">US stocks need a Coinbase account that can trade them, and trade only in US regular hours.</p>
            </>
          ) : (
            <p className="acct-small">Create an agent with your own instructions to trade here.</p>
          )}

          <button type="button" className="acct-quiet" onClick={disconnect} disabled={!!busy}>
            {busy === "disconnect" ? "Disconnecting..." : "Disconnect Coinbase"}
          </button>
        </>
      )}
      {note && <p className="acct-small">{note}</p>}
    </section>
  );
}
