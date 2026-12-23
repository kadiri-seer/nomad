"use client";
/**
 * Public.com. The person signs in on Public's own page. One agent with its own instructions then trades in their
 * Public brokerage account, in the markets they pick here (stocks and ETFs, crypto, options, prediction markets),
 * within the most an order may use and orders a day. Nomad's sign-in can read and trade, never move money.
 */
import { signInNote } from "@/lib/sign-in/shared";
import { useCallback, useEffect, useState } from "react";
import { ownerActionMessage } from "@/lib/agents/shared";
import { PB_MARKET_NAMES, PB_MARKETS, PB_MAX_ORDER_USD, PB_MAX_ORDERS_PER_DAY, PB_MIN_ORDER_USD, PB_STOP_ACTION, pbTradeAction, publicMessage, type PbAction, type PbMarket } from "@/lib/public-com/shared";
import { lines } from "./IbkrCard";
import type { Client } from "./types";
import { viewHeaders } from "./viewHeaders";

type Status = {
  ready: boolean;
  linked?: boolean;
  expired?: boolean;
  working?: { id: string; name: string; perOrderUsd: string; ordersPerDay: number; markets: PbMarket[] } | null;
  eligible?: { id: string; name: string }[];
};
type View = { summary?: string | null; positions?: string | null };

export function PublicCard({ client, account }: { client: Client; account: string }) {
  const [s, setS] = useState<Status | null>(null);
  const [view, setView] = useState<View | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [pick, setPick] = useState("");
  const [amount, setAmount] = useState("50");
  const [perDay, setPerDay] = useState(2);
  const [markets, setMarkets] = useState<PbMarket[]>(["stocks"]);

  const read = useCallback(async () => {
    const r = await fetch(`/api/public-com?account=${account}`, { cache: "no-store", headers: await viewHeaders(client).catch(() => ({}) as Record<string, string>) });
    const j = (await r.json().catch(() => null)) as Status | null;
    if (j) setS(j);
  }, [account, client]);
  useEffect(() => {
    read().catch(() => undefined);
    const q = new URLSearchParams(window.location.search);
    if (q.get("public") === "connected") setNote("Public is connected. Pick the agent that trades there below.");
    else if (q.get("public") === "error") setNote(signInNote("Public", q.get("why")));
  }, [read]);

  const signed = async (action: PbAction) => {
    const at = Date.now();
    const signature = await client.owner.signMessage({ message: publicMessage(client.signer, action, at) });
    const r = await fetch("/api/public-com", { method: "POST", cache: "no-store", headers: { "content-type": "application/json" }, body: JSON.stringify({ signer: client.signer, at, signature, action }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) {
      if (j.expired) await read();
      throw new Error(typeof j.error === "string" ? j.error : "That didn't work. Try again.");
    }
    return j;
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
      const j = (await signed("connect")) as { url?: string };
      if (!j.url) throw new Error("Public's sign-in didn't start. Try again.");
      window.location.href = j.url;
    });
  const disconnect = () =>
    run("disconnect", async () => {
      await signed("disconnect");
      setView(null);
      await read();
      setNote("Disconnected. Nomad forgot your Public sign-in and no agent trades there now. Check open orders in Public.");
    });
  const show = () => run("view", async () => setView((await signed("view")) as View));
  const toggle = (m: PbMarket) => setMarkets((x) => (x.includes(m) ? x.filter((y) => y !== m) : PB_MARKETS.filter((y) => y === m || x.includes(y))));
  const setAgent = (id: string, on: boolean) =>
    run(on ? "on" : "off", async () => {
      const at = Date.now();
      const limits = { perOrderUsd: String(Number(amount)), ordersPerDay: perDay, markets };
      const signature = await client.owner.signMessage({ message: ownerActionMessage(id, on ? pbTradeAction(limits) : PB_STOP_ACTION, at) });
      const r = await fetch(`/api/agents/one/${id}`, { method: "POST", cache: "no-store", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "public", on, ...limits, at, signature }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(typeof j.error === "string" ? j.error : "That didn't work. Try again.");
      await read();
      setNote(on ? "Set. Its next run is within 15 minutes." : "Stopped. Check open orders in Public.");
    });

  if (!s || !s.ready) return null;
  const linked = !!s.linked && !s.expired;
  const amountOk = /^\d{1,4}(\.\d{1,2})?$/.test(amount) && Number(amount) >= PB_MIN_ORDER_USD && Number(amount) <= PB_MAX_ORDER_USD;
  const choices = s.eligible ?? [];
  const w = s.working;
  const shown = view ? [...lines(view.summary), ...lines(view.positions)] : [];

  return (
    <section id="public" className={`acct-card${linked ? " tg-linked" : ""}`}>
      <div className="acct-between">
        <h2 className="acct-h3">Public</h2>
        {linked && <span className="tg-badge">Connected</span>}
      </div>

      {!linked ? (
        <>
          <p className="acct-body">Let one of your agents trade stocks, crypto, options and prediction markets in your Public account, in the markets you pick.</p>
          {s.expired && <p className="acct-small">Your Public sign-in has ended. Connect again to keep your agent trading.</p>}
          <button type="button" className="acct-secondary" onClick={connect} disabled={!!busy}>
            {busy === "connect" ? "Opening Public..." : s.expired ? "Connect Public again" : "Connect Public"}
          </button>
          <p className="acct-small">You sign in on Public&apos;s own page. Nomad asks only to read and trade: it can&apos;t deposit, withdraw or transfer money.</p>
        </>
      ) : (
        <>
          {view ? (
            shown.length ? (
              shown.map((l, i) => (
                <p className="acct-small" key={i}>
                  {l}
                </p>
              ))
            ) : (
              <p className="acct-small">Public didn&apos;t return a portfolio for this sign-in.</p>
            )
          ) : (
            <button type="button" className="acct-quiet" onClick={show} disabled={!!busy}>
              {busy === "view" ? "Asking Public..." : "Show the portfolio"}
            </button>
          )}

          {w ? (
            <>
              <p className="acct-body">
                {w.name} trades {w.markets.map((m) => PB_MARKET_NAMES[m]).join(", ")} here: up to ${w.perOrderUsd} an order, {w.ordersPerDay} a day.
              </p>
              <button type="button" className="acct-quiet" onClick={() => setAgent(w.id, false)} disabled={!!busy}>
                {busy === "off" ? "Stopping..." : `Stop ${w.name} trading here`}
              </button>
            </>
          ) : choices.length ? (
            <>
              <select className="acct-input" value={pick} onChange={(e) => setPick(e.target.value)} aria-label="Agent">
                <option value="">Choose an agent</option>
                {choices.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
              </select>
              <p className="acct-small">What it may trade</p>
              {PB_MARKETS.map((m) => (
                <label className="acct-small" key={m}>
                  <input type="checkbox" checked={markets.includes(m)} onChange={() => toggle(m)} /> {PB_MARKET_NAMES[m][0].toUpperCase() + PB_MARKET_NAMES[m].slice(1)}
                </label>
              ))}
              <input className="acct-input" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value.trim())} aria-label="Dollars per order" />
              <p className="acct-small">Dollars per order, ${PB_MIN_ORDER_USD} to ${PB_MAX_ORDER_USD}.</p>
              <select className="acct-input" value={perDay} onChange={(e) => setPerDay(Number(e.target.value))} aria-label="Orders a day">
                {Array.from({ length: PB_MAX_ORDERS_PER_DAY }, (_, i) => i + 1).map((n) => (
                  <option key={n} value={n}>
                    {n} order{n > 1 ? "s" : ""} a day
                  </option>
                ))}
              </select>
              <button type="button" className="acct-secondary" onClick={() => setAgent(pick, true)} disabled={!pick || !amountOk || !markets.length || !!busy}>
                {busy === "on" ? "Setting..." : "Let it trade Public"}
              </button>
            </>
          ) : (
            <p className="acct-small">Create an agent with your own instructions to trade here.</p>
          )}

          <button type="button" className="acct-quiet" onClick={disconnect} disabled={!!busy}>
            {busy === "disconnect" ? "Disconnecting..." : "Disconnect Public"}
          </button>
        </>
      )}
      {note && <p className="acct-small">{note}</p>}
    </section>
  );
}
