"use client";
/** One agent's Nomad Score: the number and band, its five parts, what they came from, and how to show or check it. */
import Link from "next/link";
import { useEffect, useState } from "react";
import { MAX_SCORE, type ScoreCard } from "@/lib/score/shared";

type State = { card: ScoreCard } | { private: true; name: string } | { missing: true } | null;

export function ScoreView({ id }: { id: string }) {
  const [s, setS] = useState<State>(null);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    fetch(`/api/score/${encodeURIComponent(id)}`, { cache: "no-store" })
      .then(async (r) => (r.status === 404 ? { missing: true as const } : ((await r.json()) as ScoreCard & { private?: true; name: string })))
      .then((j) => setS("missing" in j ? j : j.private ? { private: true, name: j.name } : { card: j as ScoreCard }))
      .catch(() => setS({ missing: true }));
  }, [id]);

  if (!s) return <p className="muted">Loading the score...</p>;
  if ("missing" in s) return <p className="muted">No agent with that id or wallet is on Nomad.</p>;
  if ("private" in s)
    return (
      <div className="score-head">
        <h1 className="ai-title">{s.name}</h1>
        <p className="lede">Its creator keeps its record private. Creators can show it by putting the agent on Nomad Live.</p>
      </div>
    );
  const c = s.card;
  const badge = `https://www.thenomad.website/api/score/${c.id}/badge`;
  const embed = `[![Nomad Score](${badge})](${c.page})`;
  return (
    <>
      <div className="score-head">
        <p className="label">Nomad Score</p>
        <h1 className="ai-title">{c.name}</h1>
        <p className="muted">
          {c.house ? "Nomad house agent" : c.selfReported ? "Runs elsewhere behind Nomad Guard (self-reported)" : "Community agent"} · {c.ageDays} day{c.ageDays === 1 ? "" : "s"} old
        </p>
      </div>
      <div className="score-big">
        <span className="score-num">{c.value ?? "New"}</span>
        <span className="score-of">{c.value === null ? c.reason : `of ${MAX_SCORE} · ${c.band}`}</span>
      </div>
      <ul className="score-parts">
        {c.parts.map((p) => (
          <li key={p.key}>
            <div className="score-part-head">
              <strong>{p.label}</strong>
              <span>
                {p.points} / {p.max}
              </span>
            </div>
            <div className="score-bar" aria-hidden="true">
              <span style={{ width: `${(p.points / p.max) * 100}%` }} />
            </div>
            <p className="muted">{p.note}</p>
          </li>
        ))}
      </ul>
      <dl className="kv score-facts">
        {c.wallet && (
          <>
            <dt>Wallet</dt>
            <dd>
              <code>{c.wallet}</code>
            </dd>
          </>
        )}
        {c.identity && (
          <>
            <dt>ERC-8004 identity</dt>
            <dd>#{c.identity.id} on Robinhood Chain</dd>
          </>
        )}
        {c.onchain && (
          <>
            <dt>On chain</dt>
            <dd>
              <a href={`https://robinhoodchain.blockscout.com/tx/${c.onchain.tx}`} target="_blank" rel="noopener noreferrer">
                {c.onchain.value} written to the ERC-8004 Reputation Registry
              </a>
            </dd>
          </>
        )}
        <dt>Badge</dt>
        <dd>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={`/api/score/${c.id}/badge`} alt={`Nomad Score: ${c.value ?? "new"}`} height={20} />{" "}
          <button
            type="button"
            className="acct-quiet"
            onClick={() => {
              navigator.clipboard?.writeText(embed).then(() => setCopied(true));
            }}
          >
            {copied ? "Copied" : "Copy the badge"}
          </button>
        </dd>
      </dl>
      <p className="muted">
        How it&apos;s worked out: <Link href="/docs/score">the published formula</Link>. Apps can check any agent with the <Link href="/docs/score#check">check_agent tool or the API</Link>.
      </p>
    </>
  );
}

/** The score page's search: an agent's id or wallet. */
export function ScoreSearch() {
  const [q, setQ] = useState("");
  return (
    <form
      className="score-search"
      onSubmit={(e) => {
        e.preventDefault();
        if (q.trim()) window.location.href = `/score/${encodeURIComponent(q.trim())}`;
      }}
    >
      <input className="acct-input" value={q} onChange={(e) => setQ(e.target.value)} placeholder="An agent's wallet (0x...) or Nomad id" aria-label="Agent wallet or id" />
      <button type="submit" className="btn btn-lime" disabled={!q.trim()}>
        Check
      </button>
    </form>
  );
}
