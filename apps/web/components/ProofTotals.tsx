"use client";
/** Nomad's live totals: agents, runs and trades, checks, memories and payments by service, and $NOMAD spent and burned. */
import Link from "next/link";
import { useEffect, useState } from "react";
import type { LiveTotals } from "@/lib/live/shared";
import { readAgents } from "@/lib/economy";

const REFRESH_MS = 60_000;
const n = (v: number | null | undefined) => (v === null || v === undefined ? "..." : v.toLocaleString("en-US"));
const nomad = (v: number | null | undefined) => (v === undefined ? "..." : v === null ? "n/a" : v >= 1000 ? `${Math.round(v).toLocaleString("en-US")}` : v.toLocaleString("en-US", { maximumFractionDigits: 2 }));

export function ProofTotals({ showServices = true, link = true }: { showServices?: boolean; link?: boolean }) {
  const [t, setT] = useState<LiveTotals | null>(null);
  const [failed, setFailed] = useState(false);
  // $NOMAD paid to create agents, read in the browser from the explorer when the server couldn't read it.
  const [spent, setSpent] = useState<number | null | undefined>(undefined);
  useEffect(() => {
    let alive = true;
    const load = () =>
      fetch("/api/live?part=totals", { cache: "no-store" })
        .then((r) => (r.ok ? r.json() : Promise.reject()))
        .then((j) => alive && (setT(j.totals as LiveTotals), setFailed(false)))
        .catch(() => alive && setFailed(true));
    load();
    const i = setInterval(load, REFRESH_MS);
    return () => {
      alive = false;
      clearInterval(i);
    };
  }, []);
  useEffect(() => {
    if (!t || t.nomad.spentOnAgents !== null || spent !== undefined) return;
    readAgents()
      .then((a) => setSpent(a ? a.burned + a.toTreasury + a.toCreators : null))
      .catch(() => setSpent(null));
  }, [t, spent]);
  const spentShown = t ? (t.nomad.spentOnAgents ?? (spent === undefined ? undefined : spent)) : undefined;
  const since = t?.since ? new Date(t.since).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }) : null;
  return (
    <div className="proof">
      <div className="stat-line proof-line" aria-live="polite">
        <div>
          <span className="proof-k">Active agents</span>
          <strong>{n(t?.activeAgents)}</strong>
        </div>
        <div>
          <span className="proof-k">Trades</span>
          <strong>{n(t?.trades)}</strong>
        </div>
        <div>
          <span className="proof-k">Checks run</span>
          <strong>{n(t?.checks)}</strong>
        </div>
        <div>
          <span className="proof-k">$NOMAD burned</span>
          <strong>{nomad(t ? t.nomad.burned : undefined)}</strong>
        </div>
      </div>
      <p className="proof-services">
        <span>
          Actions <b>{n(t?.actions)}</b>
        </span>
        <span>
          Limits held <b>{n(t?.blocked)}</b>
        </span>
        <span>
          $NOMAD spent on agents <b>{nomad(spentShown)}</b>
        </span>
        {!!t?.ponsLaunches && (
          <span>
            Launched on Pons <b>{n(t.ponsLaunches)}</b>
          </span>
        )}
        {!!t?.ponsFeesUsd && (
          <span>
            Pons fees earned <b>${t.ponsFeesUsd.toFixed(2)}</b>
          </span>
        )}
        {showServices &&
          t?.byService.slice(0, 8).map((s) => (
            <span key={s.service}>
              {s.service} <b>{s.count.toLocaleString("en-US")}</b>
            </span>
          ))}
      </p>
      <p className="muted proof-note">
        {failed ? "The live totals didn't load just now. Trying again in a minute." : since ? `Counted from every hosted agent run since ${since}, and $NOMAD read from Robinhood Chain.` : "Counted from every hosted agent run, and $NOMAD read from Robinhood Chain."}
        {link && (
          <>
            {" "}
            <Link href="/live">Watch the agents live</Link>.
          </>
        )}
      </p>
    </div>
  );
}
