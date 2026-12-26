"use client";
/**
 * Liquid. The person signs in on Liquid's own page (Co-Invest Computer). One agent with its own instructions then
 * trades perps in their Liquid account, long or short, within the most an order may use, new positions a day and the
 * highest leverage they set here. Its main use: hedging the stock tokens it holds on Robinhood Chain. Liquid's
 * sign-in can read and trade, never withdraw or transfer.
 */
import { signInNote } from "@/lib/sign-in/shared";
import { useCallback, useEffect, useState } from "react";
import { ownerActionMessage } from "@/lib/agents/shared";
import { LQ_MAX_ORDER_USD, LQ_MAX_ORDERS_PER_DAY, LQ_MIN_ORDER_USD, LQ_STOP_ACTION, liquidMessage, lqTradeAction, type LqAction } from "@/lib/liquid/shared";
import { lines } from "./IbkrCard";
import type { Client } from "./types";
import { viewHeaders } from "./viewHeaders";

type Status = {
  ready: boolean;
  linked?: boolean;
  expired?: boolean;
  working?: { id: string; name: string; perOrderUsd: string; ordersPerDay: number; maxLeverage: number } | null;
  eligible?: { id: string; name: string }[];
};
type View = { summary?: string | null; tools?: { reads: number; open: string | null; close: string | null } };
const LEVERAGE = [1, 2, 3, 5, 10, 20, 50];

export function LiquidCard({ client, account }: { client: Client; account: string }) {
  const [s, setS] = useState<Status | null>(null);
  const [view, setView] = useState<View | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [pick, setPick] = useState("");
  const [amount, setAmount] = useState(String(LQ_MIN_ORDER_USD));
  const [perDay, setPerDay] = useState(2);
  const [leverage, setLeverage] = useState(2);

  const read = useCallback(async () => {
    const r = await fetch(`/api/liquid?account=${account}`, { cache: "no-store", headers: await viewHeaders(client).catch(() => ({}) as Record<string, string>) });
    const j = (await r.json().catch(() => null)) as Status | null;
    if (j) setS(j);
  }, [account, client]);
  useEffect(() => {
    read().catch(() => undefined);
    const q = new URLSearchParams(window.location.search);
    if (q.get("liquid") === "connected") setNote("Liquid is connected. Pick the agent that trades there below.");
    else if (q.get("liquid") === "error") setNote(signInNote("Liquid", q.get("why")));
  }, [read]);

  const signed = async (action: LqAction) => {
    const at = Date.now();
    const signature = await client.owner.signMessage({ message: liquidMessage(client.signer, action, at) });
    const r = await fetch("/api/liquid", { method: "POST", cache: "no-store", headers: { "content-type": "application/json" }, body: JSON.stringify({ signer: client.signer, at, signature, action }) });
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
      if (!j.url) throw new Error("Liquid's sign-in didn't start. Try again.");
      window.location.href = j.url;
    });
  const disconnect = () =>
    run("disconnect", async () => {
      await signed("disconnect");
      setView(null);
      await read();
      setNote("Disconnected. Nomad forgot your Liquid sign-in and no agent trades there now. Check open positions in Liquid, and remove Nomad there too if you like.");
    });
  const show = () => run("view", async () => setView((await signed("view")) as View));
  const setAgent = (id: string, on: boolean) =>
    run(on ? "on" : "off", async () => {
      const at = Date.now();
      const limits = { perOrderUsd: String(Number(amount)), ordersPerDay: perDay, maxLeverage: leverage };
      const signature = await client.owner.signMessage({ message: ownerActionMessage(id, on ? lqTradeAction(limits) : LQ_STOP_ACTION, at) });
      const r = await fetch(`/api/agents/one/${id}`, { method: "POST", cache: "no-store", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "liquid", on, ...limits, at, signature }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(typeof j.error === "string" ? j.error : "That didn't work. Try again.");
      await read();
      setNote(on ? "Set. Its next run is within 15 minutes." : "Stopped. Check open positions in Liquid.");
    });

  if (!s || !s.ready) return null;
  const linked = !!s.linked && !s.expired;
  const amountOk = /^\d{1,4}(\.\d{1,2})?$/.test(amount) && Number(amount) >= LQ_MIN_ORDER_USD && Number(amount) <= LQ_MAX_ORDER_USD;
  const choices = s.eligible ?? [];
  const w = s.working;
  const shown = view ? lines(view.summary) : [];

  return (
    <section id="liquid" className={`acct-card${linked ? " tg-linked" : ""}`}>
      <div className="acct-between">
        <h2 className="acct-h3">Liquid</h2>
        {linked && <span className="tg-badge">Connected</span>}
      </div>

      {!linked ? (
        <>
          <p className="acct-body">Let one of your agents trade perps in your Liquid account, and hedge the stock tokens it holds on Robinhood Chain with a short instead of selling them.</p>
          {s.expired && <p className="acct-small">Your Liquid sign-in has ended. Connect again to keep your agent trading.</p>}
          <button type="button" className="acct-secondary" onClick={connect} disabled={!!busy}>
            {busy === "connect" ? "Opening Liquid..." : s.expired ? "Connect Liquid again" : "Connect Liquid"}
          </button>
          <p className="acct-small">You sign in on Liquid&apos;s own page. Nomad asks only to read and trade: it can&apos;t withdraw or transfer funds. Orders go straight through, without Liquid&apos;s confirmation card. Liquid has not reviewed this integration.</p>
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
              <p className="acct-small">Liquid didn&apos;t return a summary for this sign-in.</p>
            )
          ) : (
            <button type="button" className="acct-quiet" onClick={show} disabled={!!busy}>
              {busy === "view" ? "Asking Liquid..." : "Show the account"}
            </button>
          )}

          {view?.tools && !view.tools.open && <p className="acct-small">Liquid offers no tool for opening positions to this sign-in yet, so your agent can read but not trade.</p>}

          {w ? (
            <>
              <p className="acct-body">
                {w.name} trades perps here: up to ${w.perOrderUsd} an order, {w.maxLeverage}x at most, {w.ordersPerDay} new position{w.ordersPerDay > 1 ? "s" : ""} a day.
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
              <input className="acct-input" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value.trim())} aria-label="Dollars per order" />
              <p className="acct-small">Collateral per order, ${LQ_MIN_ORDER_USD} to ${LQ_MAX_ORDER_USD}. Liquid&apos;s smallest order is ${LQ_MIN_ORDER_USD}.</p>
              <select className="acct-input" value={leverage} onChange={(e) => setLeverage(Number(e.target.value))} aria-label="Highest leverage">
                {LEVERAGE.map((n) => (
                  <option key={n} value={n}>
                    Up to {n}x leverage
                  </option>
                ))}
              </select>
              <select className="acct-input" value={perDay} onChange={(e) => setPerDay(Number(e.target.value))} aria-label="New positions a day">
                {Array.from({ length: LQ_MAX_ORDERS_PER_DAY }, (_, i) => i + 1).map((n) => (
                  <option key={n} value={n}>
                    {n} new position{n > 1 ? "s" : ""} a day
                  </option>
                ))}
              </select>
              <button type="button" className="acct-secondary" onClick={() => setAgent(pick, true)} disabled={!pick || !amountOk || !!busy}>
                {busy === "on" ? "Setting..." : "Let it trade Liquid"}
              </button>
            </>
          ) : (
            <p className="acct-small">Create an agent with your own instructions to trade here.</p>
          )}

          <button type="button" className="acct-quiet" onClick={disconnect} disabled={!!busy}>
            {busy === "disconnect" ? "Disconnecting..." : "Disconnect Liquid"}
          </button>
        </>
      )}
      {note && <p className="acct-small">{note}</p>}
    </section>
  );
}
