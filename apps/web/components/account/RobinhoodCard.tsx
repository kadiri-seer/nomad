"use client";
/**
 * Robinhood (the brokerage). Connecting opens Robinhood's own sign-in page; Robinhood then lets Nomad's agents read the
 * person's accounts and place orders in their separate Agentic account only. One agent with its own instructions can
 * then trade US stocks and ETFs there, within the most an order may use and orders a day that the person sets here.
 */
import { signInNote } from "@/lib/sign-in/shared";
import { useCallback, useEffect, useState } from "react";
import { ownerActionMessage } from "@/lib/agents/shared";
import { RH_MAX_ORDER_USD, RH_MAX_ORDERS_PER_DAY, RH_MIN_ORDER_USD, RH_STOP_ACTION, rhTradeAction, robinhoodMessage, type RhAction } from "@/lib/robinhood/shared";
import type { Client } from "./types";
import { viewHeaders } from "./viewHeaders";

type Status = {
  ready: boolean;
  open?: boolean;
  linked?: boolean;
  agentic?: boolean;
  broken?: boolean;
  trading?: { id: string; name: string; perOrderUsd: string; ordersPerDay: number } | null;
  eligible?: { id: string; name: string }[];
};
type View = { last4?: string | null; value?: number | null; buyingPower?: number | null; positions?: { symbol: string; quantity: number }[]; agentic?: boolean };

const usd = (n: number) => `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const BACK: Record<string, string> = {
  connected: "Robinhood is connected. Pick the agent that trades it below.",
  "no-agentic": "Robinhood is connected, but you have no Agentic account yet. Open one in the Robinhood app, then pick your agent here."
};

export function RobinhoodCard({ client, account }: { client: Client; account: string }) {
  const [s, setS] = useState<Status | null>(null);
  const [view, setView] = useState<View | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [pick, setPick] = useState("");
  const [amount, setAmount] = useState("5");
  const [perDay, setPerDay] = useState(2);

  const read = useCallback(async () => {
    const r = await fetch(`/api/robinhood?account=${account}`, { cache: "no-store", headers: await viewHeaders(client).catch(() => ({}) as Record<string, string>) });
    const j = (await r.json().catch(() => null)) as Status | null;
    if (j) setS(j);
    return j;
  }, [account, client]);
  useEffect(() => {
    read().catch(() => undefined);
  }, [read]);

  // Back from Robinhood's sign-in page: say how it went, then tidy the address.
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    const r = q.get("robinhood");
    if (!r) return;
    setNote(r === "error" ? signInNote("Robinhood", q.get("why")) : (BACK[r] ?? signInNote("Robinhood", null)));
    q.delete("robinhood");
    q.delete("why");
    window.history.replaceState(null, "", `${window.location.pathname}${q.toString() ? `?${q}` : ""}#robinhood`);
    document.getElementById("robinhood")?.scrollIntoView({ block: "start" });
  }, []);

  const signed = async (action: RhAction) => {
    const at = Date.now();
    const signature = await client.owner.signMessage({ message: robinhoodMessage(client.signer, action, at) });
    const r = await fetch("/api/robinhood", { method: "POST", cache: "no-store", headers: { "content-type": "application/json" }, body: JSON.stringify({ signer: client.signer, at, signature, action }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(typeof j.error === "string" ? j.error : "That didn't work. Try again.");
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
      const j = (await signed("connect")) as { url: string };
      window.location.assign(j.url);
    });
  const disconnect = () =>
    run("disconnect", async () => {
      await signed("disconnect");
      setView(null);
      await read();
      setNote("Disconnected. Nomad forgot your Robinhood sign-in, and no agent trades there now.");
    });
  const show = () =>
    run("view", async () => {
      setView((await signed("view")) as View);
    });
  const setAgent = (id: string, on: boolean) =>
    run(on ? "on" : "off", async () => {
      const at = Date.now();
      const per = String(Number(amount));
      const action = on ? rhTradeAction(per, perDay) : RH_STOP_ACTION;
      const signature = await client.owner.signMessage({ message: ownerActionMessage(id, action, at) });
      const r = await fetch(`/api/agents/one/${id}`, { method: "POST", cache: "no-store", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "robinhood", on, perOrderUsd: per, ordersPerDay: perDay, at, signature }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(typeof j.error === "string" ? j.error : "That didn't work. Try again.");
      await read();
      setNote(on ? "Set. Its next run is within 15 minutes; it trades only while the US market is open." : "Stopped. Anything it bought stays in your Agentic account.");
    });

  if (!s || !s.ready) return null;
  const linked = !!s.linked && !s.broken;
  const amountOk = /^\d{1,3}(\.\d{1,2})?$/.test(amount) && Number(amount) >= RH_MIN_ORDER_USD && Number(amount) <= RH_MAX_ORDER_USD;
  const choices = s.eligible ?? [];

  return (
    <section id="robinhood" className={`acct-card${linked ? " tg-linked" : ""}`}>
      <div className="acct-between">
        <h2 className="acct-h3">Robinhood</h2>
        {linked && <span className="tg-badge">Connected</span>}
      </div>

      {!linked ? (
        <>
          <p className="acct-body">Let one of your agents trade US stocks and ETFs in your Robinhood account. Robinhood keeps it to a separate Agentic account that you fund, so the rest of your money stays out of reach. You sign in on Robinhood&apos;s own page; Nomad never sees your password.</p>
          {s.broken && <p className="acct-small">Robinhood ended your last sign-in. Connect again to keep trading.</p>}
          {s.open === false && <p className="acct-small">Robinhood isn&apos;t taking new connections from Nomad right now. Try again later.</p>}
          <button type="button" className="acct-secondary" onClick={connect} disabled={!!busy || s.open === false}>
            {busy === "connect" ? "Opening Robinhood..." : s.broken ? "Connect Robinhood again" : "Connect Robinhood"}
          </button>
          <p className="acct-small">For Robinhood customers in the US. Open an Agentic account in the Robinhood app first, or after connecting.</p>
        </>
      ) : (
        <>
          {!s.agentic ? (
            <p className="acct-body">Connected, but there&apos;s no Agentic account yet. Open one in the Robinhood app and fund it, then come back here.</p>
          ) : view ? (
            <>
              <div className="acct-between">
                <span className="acct-body">Agentic account{view.last4 ? ` ...${view.last4}` : ""}</span>
                <strong>{view.value !== null && view.value !== undefined ? usd(view.value) : ""}</strong>
              </div>
              {view.buyingPower !== null && view.buyingPower !== undefined && (
                <div className="acct-between">
                  <span className="acct-small">Buying power</span>
                  <span className="acct-small">{usd(view.buyingPower)}</span>
                </div>
              )}
              {(view.positions ?? []).map((p) => (
                <div className="acct-between" key={p.symbol}>
                  <span className="acct-small">{p.symbol}</span>
                  <span className="acct-small">{p.quantity.toLocaleString("en-US", { maximumFractionDigits: 6 })} shares</span>
                </div>
              ))}
            </>
          ) : (
            <button type="button" className="acct-quiet" onClick={show} disabled={!!busy}>
              {busy === "view" ? "Asking Robinhood..." : "Show what's in the Agentic account"}
            </button>
          )}

          {s.agentic &&
            (s.trading ? (
              <>
                <p className="acct-body">
                  {s.trading.name} trades here: up to ${s.trading.perOrderUsd} an order, {s.trading.ordersPerDay} order{s.trading.ordersPerDay > 1 ? "s" : ""} a day, while the US market is open.
                </p>
                <button type="button" className="acct-quiet" onClick={() => setAgent(s.trading!.id, false)} disabled={!!busy}>
                  {busy === "off" ? "Stopping..." : `Stop ${s.trading.name} trading here`}
                </button>
              </>
            ) : choices.length ? (
              <>
                <p className="acct-body">Pick the agent that trades here, the most one order may use, and how many orders a day.</p>
                <select className="acct-input" value={pick} onChange={(e) => setPick(e.target.value)}>
                  <option value="">Choose an agent</option>
                  {choices.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name}
                    </option>
                  ))}
                </select>
                <input className="acct-input" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value.trim())} aria-label="Dollars per order" />
                <p className="acct-small">Dollars per order, ${RH_MIN_ORDER_USD} to ${RH_MAX_ORDER_USD}.</p>
                <select className="acct-input" value={perDay} onChange={(e) => setPerDay(Number(e.target.value))} aria-label="Orders a day">
                  {Array.from({ length: RH_MAX_ORDERS_PER_DAY }, (_, i) => i + 1).map((n) => (
                    <option key={n} value={n}>
                      {n} order{n > 1 ? "s" : ""} a day
                    </option>
                  ))}
                </select>
                <button type="button" className="acct-secondary" onClick={() => setAgent(pick, true)} disabled={!pick || !amountOk || !!busy}>
                  {busy === "on" ? "Setting..." : "Let it trade Robinhood"}
                </button>
                <p className="acct-small">If trade approvals are on in Robinhood, approve each order in the Robinhood app. Turn them off there to let your agent trade alone.</p>
              </>
            ) : (
              <p className="acct-small">Create an agent with your own instructions to trade here.</p>
            ))}

          <button type="button" className="acct-quiet" onClick={disconnect} disabled={!!busy}>
            {busy === "disconnect" ? "Disconnecting..." : "Disconnect Robinhood"}
          </button>
        </>
      )}
      {note && <p className="acct-small">{note}</p>}
    </section>
  );
}
