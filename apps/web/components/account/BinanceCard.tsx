"use client";
/**
 * Binance. The person signs in on Binance and gives Nomad access to an Agentic sub-account, which starts empty and which
 * they fund themselves. One agent with its own instructions can then trade spot there, within the most an order may use
 * and orders a day that the person sets here. Binance gives agents no way to withdraw from the sub-account.
 */
import { signInNote } from "@/lib/sign-in/shared";
import { useCallback, useEffect, useState } from "react";
import { ownerActionMessage } from "@/lib/agents/shared";
import { BN_MAX_ORDER_USD, BN_MAX_ORDERS_PER_DAY, BN_MIN_ORDER_USD, BN_STOP_ACTION, binanceMessage, bnTradeAction, type BnAction } from "@/lib/binance/shared";
import type { Client } from "./types";
import { viewHeaders } from "./viewHeaders";

type Status = {
  ready: boolean;
  linked?: boolean;
  expired?: boolean;
  trading?: { id: string; name: string; perOrderUsd: string; ordersPerDay: number } | null;
  eligible?: { id: string; name: string }[];
};
type View = { balances?: { asset: string; free: number; locked: number }[] };

const amountText = (n: number) => n.toLocaleString("en-US", { maximumFractionDigits: 8 });

export function BinanceCard({ client, account }: { client: Client; account: string }) {
  const [s, setS] = useState<Status | null>(null);
  const [view, setView] = useState<View | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [pick, setPick] = useState("");
  const [amount, setAmount] = useState("10");
  const [perDay, setPerDay] = useState(2);

  const read = useCallback(async () => {
    const r = await fetch(`/api/binance?account=${account}`, { cache: "no-store", headers: await viewHeaders(client).catch(() => ({}) as Record<string, string>) });
    const j = (await r.json().catch(() => null)) as Status | null;
    if (j) setS(j);
  }, [account, client]);
  useEffect(() => {
    read().catch(() => undefined);
    // Back from Binance's sign-in page.
    const q = new URLSearchParams(window.location.search);
    if (q.get("binance") === "connected") setNote("Binance is connected. Fund your Agentic sub-account on Binance, then pick the agent that trades it below.");
    else if (q.get("binance") === "error") setNote(signInNote("Binance", q.get("why")));
  }, [read]);

  const signed = async (action: BnAction) => {
    const at = Date.now();
    const signature = await client.owner.signMessage({ message: binanceMessage(client.signer, action, at) });
    const r = await fetch("/api/binance", { method: "POST", cache: "no-store", headers: { "content-type": "application/json" }, body: JSON.stringify({ signer: client.signer, at, signature, action }) });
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
      if (!j.url) throw new Error("Binance's sign-in didn't start. Try again.");
      window.location.href = j.url;
    });
  const disconnect = () =>
    run("disconnect", async () => {
      await signed("disconnect");
      setView(null);
      await read();
      setNote("Disconnected. Nomad forgot your Binance sign-in, and no agent trades there now. You can also disconnect Nomad on Binance, under Sub-account.");
    });
  const show = () => run("view", async () => setView((await signed("view")) as View));
  const setAgent = (id: string, on: boolean) =>
    run(on ? "on" : "off", async () => {
      const at = Date.now();
      const limits = { perOrderUsd: String(Number(amount)), ordersPerDay: perDay };
      const signature = await client.owner.signMessage({ message: ownerActionMessage(id, on ? bnTradeAction(limits) : BN_STOP_ACTION, at) });
      const r = await fetch(`/api/agents/one/${id}`, { method: "POST", cache: "no-store", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "binance", on, ...limits, at, signature }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(typeof j.error === "string" ? j.error : "That didn't work. Try again.");
      await read();
      setNote(on ? "Set. Its next run is within 15 minutes." : "Stopped. Anything it bought stays in your sub-account.");
    });

  if (!s || !s.ready) return null;
  const linked = !!s.linked && !s.expired;
  const amountOk = /^\d{1,3}(\.\d{1,2})?$/.test(amount) && Number(amount) >= BN_MIN_ORDER_USD && Number(amount) <= BN_MAX_ORDER_USD;
  const choices = s.eligible ?? [];

  return (
    <section id="binance" className={`acct-card${linked ? " tg-linked" : ""}`}>
      <div className="acct-between">
        <h2 className="acct-h3">Binance</h2>
        {linked && <span className="tg-badge">Connected</span>}
      </div>

      {!linked ? (
        <>
          <p className="acct-body">Let one of your agents trade crypto on Binance, inside an Agentic sub-account that starts empty and holds only what you move in. It can&apos;t withdraw.</p>
          {s.expired && <p className="acct-small">Your Binance sign-in has ended. Connect again to keep your agent trading.</p>}
          <button type="button" className="acct-secondary" onClick={connect} disabled={!!busy}>
            {busy === "connect" ? "Opening Binance..." : s.expired ? "Connect Binance again" : "Connect Binance"}
          </button>
          <p className="acct-small">On Binance, allow Market data, Account and Trade. Transfer isn&apos;t needed. Binance makes the sub-account when you first connect.</p>
        </>
      ) : (
        <>
          {view ? (
            (view.balances ?? []).length ? (
              (view.balances ?? []).map((b) => (
                <div className="acct-between" key={b.asset}>
                  <span className="acct-small">{b.asset}</span>
                  <span className="acct-small">{amountText(b.free + b.locked)}</span>
                </div>
              ))
            ) : (
              <p className="acct-small">The sub-account is empty. On Binance, open Sub-account, then Asset Management, and transfer in what your agent may use.</p>
            )
          ) : (
            <button type="button" className="acct-quiet" onClick={show} disabled={!!busy}>
              {busy === "view" ? "Asking Binance..." : "Show what's in the sub-account"}
            </button>
          )}

          {s.trading ? (
            <>
              <p className="acct-body">
                {s.trading.name} trades here: up to ${s.trading.perOrderUsd} an order, {s.trading.ordersPerDay} order{s.trading.ordersPerDay > 1 ? "s" : ""} a day.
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
              <p className="acct-small">Dollars per order, ${BN_MIN_ORDER_USD} to ${BN_MAX_ORDER_USD}.</p>
              <select className="acct-input" value={perDay} onChange={(e) => setPerDay(Number(e.target.value))} aria-label="Orders a day">
                {Array.from({ length: BN_MAX_ORDERS_PER_DAY }, (_, i) => i + 1).map((n) => (
                  <option key={n} value={n}>
                    {n} order{n > 1 ? "s" : ""} a day
                  </option>
                ))}
              </select>
              <button type="button" className="acct-secondary" onClick={() => setAgent(pick, true)} disabled={!pick || !amountOk || !!busy}>
                {busy === "on" ? "Setting..." : "Let it trade Binance"}
              </button>
            </>
          ) : (
            <p className="acct-small">Create an agent with your own instructions to trade here.</p>
          )}

          <button type="button" className="acct-quiet" onClick={disconnect} disabled={!!busy}>
            {busy === "disconnect" ? "Disconnecting..." : "Disconnect Binance"}
          </button>
        </>
      )}
      {note && <p className="acct-small">{note}</p>}
    </section>
  );
}
