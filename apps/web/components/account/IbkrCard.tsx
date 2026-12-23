"use client";
/**
 * Interactive Brokers. The person logs in on IBKR's own page. One agent with its own instructions then either
 * suggests trades (AI Instructions they approve in IBKR) or, for accounts IBKR has approved for Autonomous Trading,
 * places orders in their AI Partition, within the most an order may use and orders a day that they set here.
 */
import { signInNote } from "@/lib/sign-in/shared";
import { useCallback, useEffect, useState } from "react";
import { ownerActionMessage } from "@/lib/agents/shared";
import { IB_MAX_ORDER_USD, IB_MAX_ORDERS_PER_DAY, IB_MIN_ORDER_USD, IB_STOP_ACTION, ibkrMessage, ibTradeAction, type IbAction, type IbMode } from "@/lib/ibkr/shared";
import type { Client } from "./types";
import { viewHeaders } from "./viewHeaders";

type Status = {
  ready: boolean;
  linked?: boolean;
  expired?: boolean;
  working?: { id: string; name: string; mode: IbMode; perOrderUsd: string; ordersPerDay: number; options: boolean } | null;
  eligible?: { id: string; name: string }[];
};
type View = { summary?: string | null; positions?: string | null };

/** IBKR's answer as a few readable lines, whatever shape it comes in. */
export function lines(text: string | null | undefined): string[] {
  if (!text) return [];
  try {
    const j = JSON.parse(text);
    const flat: string[] = [];
    const walk = (x: unknown, label: string) => {
      if (flat.length >= 12) return;
      if (Array.isArray(x)) x.slice(0, 8).forEach((v, i) => walk(v, label || String(i + 1)));
      else if (x && typeof x === "object") {
        const r = x as Record<string, unknown>;
        const name = r.symbol ?? r.ticker ?? r.description ?? r.contractDesc;
        if (name && (r.position ?? r.quantity ?? r.qty) !== undefined) flat.push(`${String(name)}: ${String(r.position ?? r.quantity ?? r.qty)}${r.mktValue ?? r.market_value ? `, $${String(r.mktValue ?? r.market_value)}` : ""}`);
        else for (const [k, v] of Object.entries(r)) walk(v, k);
      } else if (label && (typeof x === "number" || (typeof x === "string" && x.length < 40))) flat.push(`${label.replace(/_/g, " ")}: ${String(x)}`);
    };
    walk(j, "");
    return flat;
  } catch {
    return text.split("\n").filter(Boolean).slice(0, 8);
  }
}

export function IbkrCard({ client, account }: { client: Client; account: string }) {
  const [s, setS] = useState<Status | null>(null);
  const [view, setView] = useState<View | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [pick, setPick] = useState("");
  const [mode, setMode] = useState<IbMode>("suggest");
  const [amount, setAmount] = useState("100");
  const [perDay, setPerDay] = useState(2);
  const [options, setOptions] = useState(false);

  const read = useCallback(async () => {
    const r = await fetch(`/api/ibkr?account=${account}`, { cache: "no-store", headers: await viewHeaders(client).catch(() => ({}) as Record<string, string>) });
    const j = (await r.json().catch(() => null)) as Status | null;
    if (j) setS(j);
  }, [account, client]);
  useEffect(() => {
    read().catch(() => undefined);
    const q = new URLSearchParams(window.location.search);
    if (q.get("ibkr") === "connected") setNote("Interactive Brokers is connected. Pick the agent that works there below.");
    else if (q.get("ibkr") === "error") setNote(signInNote("Interactive Brokers", q.get("why")));
  }, [read]);

  const signed = async (action: IbAction) => {
    const at = Date.now();
    const signature = await client.owner.signMessage({ message: ibkrMessage(client.signer, action, at) });
    const r = await fetch("/api/ibkr", { method: "POST", cache: "no-store", headers: { "content-type": "application/json" }, body: JSON.stringify({ signer: client.signer, at, signature, action }) });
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
      if (!j.url) throw new Error("IBKR's sign-in didn't start. Try again.");
      window.location.href = j.url;
    });
  const disconnect = () =>
    run("disconnect", async () => {
      await signed("disconnect");
      setView(null);
      await read();
      setNote("Disconnected. Nomad forgot your IBKR sign-in and no agent works there now. Check open orders in IBKR.");
    });
  const show = () => run("view", async () => setView((await signed("view")) as View));
  const setAgent = (id: string, on: boolean) =>
    run(on ? "on" : "off", async () => {
      const at = Date.now();
      const limits = { mode, perOrderUsd: String(Number(amount)), ordersPerDay: perDay, options };
      const signature = await client.owner.signMessage({ message: ownerActionMessage(id, on ? ibTradeAction(limits) : IB_STOP_ACTION, at) });
      const r = await fetch(`/api/agents/one/${id}`, { method: "POST", cache: "no-store", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "ibkr", on, ...limits, at, signature }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(typeof j.error === "string" ? j.error : "That didn't work. Try again.");
      await read();
      setNote(on ? "Set. Its next run is within 15 minutes." : "Stopped. Check open orders in IBKR.");
    });

  if (!s || !s.ready) return null;
  const linked = !!s.linked && !s.expired;
  const amountOk = /^\d{1,4}(\.\d{1,2})?$/.test(amount) && Number(amount) >= IB_MIN_ORDER_USD && Number(amount) <= IB_MAX_ORDER_USD;
  const choices = s.eligible ?? [];
  const w = s.working;

  return (
    <section id="ibkr" className={`acct-card${linked ? " tg-linked" : ""}`}>
      <div className="acct-between">
        <h2 className="acct-h3">Interactive Brokers</h2>
        {linked && <span className="tg-badge">Connected</span>}
      </div>

      {!linked ? (
        <>
          <p className="acct-body">Let one of your agents work in your IBKR account: suggest stock and ETF trades for you to approve, or place them itself in an AI Partition you fund.</p>
          {s.expired && <p className="acct-small">Your IBKR sign-in has ended. Connect again to keep your agent working.</p>}
          <button type="button" className="acct-secondary" onClick={connect} disabled={!!busy}>
            {busy === "connect" ? "Opening IBKR..." : s.expired ? "Connect IBKR again" : "Connect Interactive Brokers"}
          </button>
          <p className="acct-small">You log in on IBKR&apos;s own page. Nomad never sees your IBKR login, and IBKR gives agents no way to move money.</p>
        </>
      ) : (
        <>
          {view ? (
            [...lines(view.summary), ...lines(view.positions)].length ? (
              [...lines(view.summary), ...lines(view.positions)].map((l, i) => (
                <p className="acct-small" key={i}>
                  {l}
                </p>
              ))
            ) : (
              <p className="acct-small">IBKR didn&apos;t return a summary for this sign-in.</p>
            )
          ) : (
            <button type="button" className="acct-quiet" onClick={show} disabled={!!busy}>
              {busy === "view" ? "Asking IBKR..." : "Show the account"}
            </button>
          )}

          {w ? (
            <>
              <p className="acct-body">
                {w.name} {w.mode === "trade" ? "places orders in your AI Partition" : "suggests trades you approve in IBKR"}: up to ${w.perOrderUsd} an order, {w.ordersPerDay} a day{w.options ? ", options allowed" : ""}.
              </p>
              <button type="button" className="acct-quiet" onClick={() => setAgent(w.id, false)} disabled={!!busy}>
                {busy === "off" ? "Stopping..." : `Stop ${w.name} working here`}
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
              <select className="acct-input" value={mode} onChange={(e) => setMode(e.target.value as IbMode)} aria-label="Mode">
                <option value="suggest">Suggest trades, I approve each in IBKR</option>
                <option value="trade">Trade in my AI Partition</option>
              </select>
              {mode === "trade" && <p className="acct-small">Needs IBKR Autonomous Trading switched on for your account, and an AI Partition you have funded.</p>}
              <input className="acct-input" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value.trim())} aria-label="Dollars per order" />
              <p className="acct-small">Dollars per order, ${IB_MIN_ORDER_USD} to ${IB_MAX_ORDER_USD}.</p>
              <select className="acct-input" value={perDay} onChange={(e) => setPerDay(Number(e.target.value))} aria-label="Orders a day">
                {Array.from({ length: IB_MAX_ORDERS_PER_DAY }, (_, i) => i + 1).map((n) => (
                  <option key={n} value={n}>
                    {n} order{n > 1 ? "s" : ""} a day
                  </option>
                ))}
              </select>
              <label className="acct-small">
                <input type="checkbox" checked={options} onChange={(e) => setOptions(e.target.checked)} /> Allow equity options
              </label>
              <button type="button" className="acct-secondary" onClick={() => setAgent(pick, true)} disabled={!pick || !amountOk || !!busy}>
                {busy === "on" ? "Setting..." : mode === "trade" ? "Let it trade" : "Let it suggest trades"}
              </button>
            </>
          ) : (
            <p className="acct-small">Create an agent with your own instructions to work here.</p>
          )}

          <button type="button" className="acct-quiet" onClick={disconnect} disabled={!!busy}>
            {busy === "disconnect" ? "Disconnecting..." : "Disconnect Interactive Brokers"}
          </button>
        </>
      )}
      {note && <p className="acct-small">{note}</p>}
    </section>
  );
}
