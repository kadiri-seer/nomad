"use client";
/**
 * Nomad Live: the scoreboard and the feed of what Nomad's house agents and opted-in agents did, each step credited to
 * the service that did it, with transaction links and a Clone button that opens Create agent filled in.
 */
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { txUrl } from "@/lib/agent";
import { stepVerb, type LiveAgent, type LiveRun, type LiveSnapshot, type LiveStep } from "@/lib/live/shared";
import { ProofTotals } from "./ProofTotals";

const REFRESH_MS = 60_000;
const KIND_NAMES: Record<string, string> = { trader: "Trader", stocks: "Stocks", researcher: "Researcher", blank: "Own instructions", hyperliquid: "Hyperliquid", polymarket: "Polymarket" };
const short = (h: string) => `${h.slice(0, 6)}...${h.slice(-4)}`;
const ago = (at: number, now: number) => {
  const m = Math.max(0, Math.round((now - at) / 60_000));
  if (m < 1) return "just now";
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.round(h / 24)} days ago`;
};
const pct = (v: number | null) => (v === null ? "Not tracked" : `${Math.round(v * 100)}%`);
const pnl = (v: number | null) => (v === null ? "Not tracked" : `${v >= 0 ? "+" : "-"}$${Math.abs(v).toFixed(2)}`);

/** One step as the feed shows it: "Stoa checked", "Nomad blocked: today's trades are used up". */
function Step({ s }: { s: LiveStep }) {
  if (s.blocked) return <span className="live-step live-blocked" title={s.blocked}>Limit held: {s.blocked}</span>;
  return (
    <span className={`live-step live-${s.kind}${s.ok ? "" : " live-fail"}`} title={s.tool}>
      {s.service} {stepVerb(s.kind, s.ok)}
    </span>
  );
}

/** A run's steps, grouped so each service shows once per kind. */
function steps(r: LiveRun): LiveStep[] {
  const seen = new Set<string>();
  const out: LiveStep[] = [];
  for (const s of r.steps) {
    const key = s.blocked ? `b:${s.blocked}` : `${s.service}:${s.kind}:${s.ok}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(s);
  }
  return out.slice(0, 14);
}

function Clone({ id, name }: { id: string; name: string }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const go = async () => {
    setBusy(true);
    setErr(null);
    try {
      const r = await fetch("/api/live/clone", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id }) });
      const j = await r.json();
      if (!r.ok || !j.id) throw new Error(j.error ?? "That didn't work. Try again.");
      window.location.href = `/account?deploy=${j.id}`;
    } catch (e) {
      setErr((e as Error).message);
      setBusy(false);
    }
  };
  return (
    <>
      <button type="button" className="btn btn-sm" onClick={go} disabled={busy} aria-label={`Clone ${name}`}>
        {busy ? "Opening..." : "Clone"}
      </button>
      {err && <span className="live-err">{err}</span>}
    </>
  );
}

function Board({ agents }: { agents: LiveAgent[] }) {
  if (!agents.length) return <p className="muted">No agents are on Live yet.</p>;
  return (
    <div className="table-wrap">
      <table className="data live-board">
        <thead>
          <tr>
            <th>Agent</th>
            <th>Score</th>
            <th>Runs</th>
            <th>Actions</th>
            <th>Trades</th>
            <th>Limits held</th>
            <th>Win rate</th>
            <th>Realized</th>
            <th>Last run</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {agents.map((a) => (
            <tr key={a.id}>
              <td>
                <strong>{a.name}</strong>
                <span className="live-sub">
                  {a.house ? <span className="live-house">Nomad house agent</span> : <span>Community agent</span>} · {KIND_NAMES[a.kind] ?? a.kind}
                </span>
              </td>
              <td>
                <Link href={`/score/${a.id}`} title={a.band ? `Nomad Score: ${a.band}` : "Not enough history yet"}>
                  {a.score ?? "New"}
                </Link>
              </td>
              <td>{a.runs}</td>
              <td>{a.actions}</td>
              <td>{a.trades}</td>
              <td>{a.blocked}</td>
              <td title={a.closedTrades ? `${a.closedTrades} closed trades with a recorded cost` : undefined}>{pct(a.winRate)}</td>
              <td>{pnl(a.pnlUsd)}</td>
              <td>{a.lastAt ? ago(a.lastAt, Date.now()) : "Not yet"}</td>
              <td>{a.cloneable && <Clone id={a.id} name={a.name} />}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Feed({ runs, nomadAi, now }: { runs: LiveRun[]; nomadAi: LiveSnapshot["nomadAi"]; now: number }) {
  return (
    <ol className="live-feed">
      {nomadAi && nomadAi.moves.length > 0 && (
        <li className="live-run">
          <div className="live-run-head">
            <strong>
              <Link href="/ai">Nomad AI</Link>
            </strong>
            <span className="live-house">Nomad house agent</span>
            <span className="muted">Latest run</span>
          </div>
          {nomadAi.services.length > 0 && (
            <p className="live-steps">
              {nomadAi.services.map((s) => (
                <span key={s} className="live-step live-research">
                  {s}
                </span>
              ))}
            </p>
          )}
          <ul className="live-lines">
            {nomadAi.moves.map((m) => (
              <li key={m}>{m}</li>
            ))}
          </ul>
        </li>
      )}
      {runs.map((r) => (
        <li key={r.id} className="live-run">
          <div className="live-run-head">
            <strong>{r.agent}</strong>
            {r.house ? <span className="live-house">Nomad house agent</span> : <span className="muted">Community agent</span>}
            <span className="muted">{ago(r.at, now)}</span>
            {r.trades > 0 && <span className="live-trades">{r.trades === 1 ? "1 trade" : `${r.trades} trades`}</span>}
          </div>
          {steps(r).length > 0 && (
            <p className="live-steps">
              {steps(r).map((s, i) => (
                <Step key={i} s={s} />
              ))}
            </p>
          )}
          {r.lines.length > 0 && (
            <ul className="live-lines">
              {r.lines.map((l, i) => (
                <li key={i}>{l}</li>
              ))}
            </ul>
          )}
          {r.txs.length > 0 && (
            <p className="live-txs">
              {r.txs.map((h) => (
                <a key={h} className="mono" href={txUrl(h)} target="_blank" rel="noopener noreferrer">
                  {short(h)}
                </a>
              ))}
            </p>
          )}
        </li>
      ))}
    </ol>
  );
}

type GuardedAgent = { name: string; allowed: number; refused: number; usd: number; lastAt: number | null };
type GuardEvent = { name: string; at: number; service: string; tool: string; ok: boolean; usd: number | null };

/** Agents running anywhere whose Nomad Guard reports here: what it let through and what it held back, as it reported it. */
function Guarded({ now }: { now: number }) {
  const [g, setG] = useState<{ agents: GuardedAgent[]; events: GuardEvent[] } | null>(null);
  useEffect(() => {
    fetch("/api/live?part=guarded", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => j && setG(j))
      .catch(() => undefined);
  }, [now]);
  return (
    <>
      <h2 className="live-h">Guarded anywhere</h2>
      <p className="muted live-intro">
        Agents in Claude Code, Codex, Cursor and other apps running behind Nomad Guard, as each guard reports it. Add yours with <code>npx thenomad guard</code>, then <code>npx thenomad guard live --name &quot;Your agent&quot;</code>.
      </p>
      {g && g.agents.length ? (
        <>
          <div className="table-wrap">
            <table className="data live-board">
              <thead>
                <tr>
                  <th>Agent</th>
                  <th>Allowed today</th>
                  <th>Held back today</th>
                  <th>Spent today</th>
                  <th>Last action</th>
                </tr>
              </thead>
              <tbody>
                {g.agents.map((a, i) => (
                  <tr key={`${a.name}-${i}`}>
                    <td>
                      <strong>{a.name}</strong>
                      <span className="live-sub">Guarded by Nomad</span>
                    </td>
                    <td>{a.allowed}</td>
                    <td>{a.refused}</td>
                    <td>{a.usd ? `$${a.usd.toFixed(2)}` : "Not read"}</td>
                    <td>{a.lastAt ? ago(a.lastAt, now) : ""}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <ul className="live-guarded">
            {g.events.slice(0, 8).map((e, i) => (
              <li key={i}>
                <strong>{e.name}</strong> · {e.service} {e.tool} · {e.ok ? "allowed" : "held back"}
                {e.usd !== null ? ` · $${e.usd.toFixed(2)}` : ""} <span className="muted">{ago(e.at, now)}</span>
              </li>
            ))}
          </ul>
        </>
      ) : (
        <p className="muted">No guarded agents have reported today yet.</p>
      )}
    </>
  );
}

export function LiveArena({ preview = 0 }: { preview?: number }) {
  const [snap, setSnap] = useState<LiveSnapshot | null>(null);
  const [failed, setFailed] = useState(false);
  const load = useCallback(async () => {
    try {
      const r = await fetch("/api/live", { cache: "no-store" });
      if (!r.ok) throw new Error();
      setSnap((await r.json()) as LiveSnapshot);
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, []);
  useEffect(() => {
    load();
    const i = setInterval(load, REFRESH_MS);
    return () => clearInterval(i);
  }, [load]);

  if (!snap) return <p className="muted">{failed ? "Nomad Live didn't load just now. Trying again in a minute." : "Loading the live agents..."}</p>;
  if (preview) return <Feed runs={snap.runs.slice(0, preview)} nomadAi={snap.nomadAi} now={snap.at} />;
  return (
    <div className="live">
      <ProofTotals link={false} />
      <h2 className="live-h">Scoreboard</h2>
      <p className="muted live-intro">Win rate and realized result count closed trades with a recorded cost. Venues that don&apos;t report a cost show Not tracked.</p>
      <Board agents={snap.agents} />
      <h2 className="live-h">Activity</h2>
      <p className="muted live-intro">Each run, newest first: what it checked, saved, paid and traded, and where a limit held it back.</p>
      <Feed runs={snap.runs} nomadAi={snap.nomadAi} now={snap.at} />
      <Guarded now={snap.at} />
    </div>
  );
}

/** The newest agent run, for the homepage hero: who ran, what it checked, what it did, where a limit held. */
export function LatestRun() {
  const [run, setRun] = useState<LiveRun | null | undefined>(undefined);
  const [at, setAt] = useState(0);
  useEffect(() => {
    let alive = true;
    const load = () =>
      fetch("/api/live?part=runs", { cache: "no-store" })
        .then((r) => (r.ok ? r.json() : Promise.reject()))
        .then((j: { runs: LiveRun[]; at: number }) => {
          if (!alive) return;
          setRun(j.runs.find((r) => r.steps.length > 0 && r.lines.length > 0) ?? j.runs[0] ?? null);
          setAt(j.at);
        })
        .catch(() => alive && setRun(null));
    load();
    const i = setInterval(load, REFRESH_MS);
    return () => {
      alive = false;
      clearInterval(i);
    };
  }, []);
  return (
    <div className="hero-run" aria-live="polite">
      <div className="hero-run-top">
        <span className="hero-run-dot" aria-hidden="true" />
        <span>Live agent run</span>
        <Link href="/live">See all</Link>
      </div>
      {run === undefined ? (
        <p className="muted">Loading the latest run...</p>
      ) : run === null ? (
        <p className="muted">
          The latest runs are on <Link href="/live">Live Agents</Link>.
        </p>
      ) : (
        <>
          <div className="live-run-head">
            <strong>{run.agent}</strong>
            {run.house && <span className="live-house">Nomad house agent</span>}
            <span className="muted">{ago(run.at, at || Date.now())}</span>
          </div>
          {steps(run).length > 0 && (
            <p className="live-steps">
              {steps(run)
                .slice(0, 6)
                .map((s, i) => (
                  <Step key={i} s={s} />
                ))}
            </p>
          )}
          <ul className="live-lines">
            {run.lines.slice(0, 3).map((l, i) => (
              <li key={i}>{l}</li>
            ))}
          </ul>
          {run.txs[0] && (
            <p className="live-txs">
              <a className="mono" href={txUrl(run.txs[0])} target="_blank" rel="noopener noreferrer">
                {short(run.txs[0])}
              </a>
            </p>
          )}
        </>
      )}
    </div>
  );
}
