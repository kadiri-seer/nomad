"use client";
/** Nomad's stats, shown only to team accounts. Nothing is fetched until a team member taps; the request is signed. */
import { useState } from "react";
import { REVIEWERS } from "@/lib/bounties/list";
import { statsLines, statsMessage } from "@/lib/stats/shared";
import type { NomadStats } from "@/lib/server/stats";
import type { Client } from "./types";

export const isTeam = (client: Client) => REVIEWERS.some((r) => [client.account.address, client.signer].some((a) => a.toLowerCase() === r.toLowerCase()));

export function StatsCard({ client }: { client: Client }) {
  const [stats, setStats] = useState<NomadStats | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  if (!isTeam(client)) return null;
  const load = async () => {
    setBusy(true);
    setNote(null);
    try {
      const at = Date.now();
      const signature = await client.owner.signMessage({ message: statsMessage(client.signer, at) });
      const r = await fetch("/api/stats", { method: "POST", cache: "no-store", headers: { "content-type": "application/json" }, body: JSON.stringify({ signer: client.signer, at, signature }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(typeof j.error === "string" ? j.error : "That didn't work. Try again.");
      setStats(j as NomadStats);
    } catch (e) {
      setNote((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="acct-card">
      <h2 className="acct-h2">Nomad stats</h2>
      <p className="acct-small">Only the team sees this. Also in Telegram: send /stats to the bot from a chat linked to this account.</p>
      {stats && (
        <ul className="acct-list">
          {statsLines(stats).map((l) => (
            <li key={l}>{l}</li>
          ))}
        </ul>
      )}
      {stats && <p className="acct-small">As of {new Date(stats.at).toUTCString().slice(5, 22)} UTC.</p>}
      {note && <p className="acct-small">{note}</p>}
      <button type="button" className="acct-secondary" onClick={load} disabled={busy}>
        {busy ? "Counting" : stats ? "Refresh" : "Show stats"}
      </button>
    </div>
  );
}
