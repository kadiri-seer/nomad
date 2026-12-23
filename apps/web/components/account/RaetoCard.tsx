"use client";
/**
 * Raeto, for your agents' AI. Connecting opens Raeto's own sign-in page, where you choose how much Nomad may spend from
 * your Raeto credits. Then each agent can run its AI through Raeto on a model you pick, from its card.
 */
import { signInNote } from "@/lib/sign-in/shared";
import { useCallback, useEffect, useState } from "react";
import { raetoMessage, RAETO_MODELS, type RaetoAction } from "@/lib/raeto/shared";
import type { Client } from "./types";

type Status = { ready: boolean; open?: boolean; linked?: boolean; broken?: boolean; balanceUsd?: number | null; agents?: { id: string; name: string; model: string; runs: number; viaNomad: number }[] };
const modelLabel = (id: string) => RAETO_MODELS.find((m) => m.id === id)?.label ?? id;

export function RaetoCard({ client, account }: { client: Client; account: string }) {
  const [s, setS] = useState<Status | null>(null);
  const [busy, setBusy] = useState<RaetoAction | null>(null);
  const [note, setNote] = useState<string | null>(null);

  const read = useCallback(async () => {
    const r = await fetch(`/api/raeto?account=${account}`, { cache: "no-store" });
    const j = (await r.json().catch(() => null)) as Status | null;
    if (j) setS(j);
  }, [account]);
  useEffect(() => {
    read().catch(() => undefined);
  }, [read]);
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    const r = q.get("raeto");
    if (!r) return;
    setNote(r === "connected" ? "Raeto is connected. Pick which agents use it on their cards." : signInNote("Raeto", q.get("why")));
    q.delete("raeto");
    q.delete("why");
    window.history.replaceState(null, "", `${window.location.pathname}${q.toString() ? `?${q}` : ""}#raeto`);
    document.getElementById("raeto")?.scrollIntoView({ block: "start" });
  }, []);

  const act = async (action: RaetoAction) => {
    setBusy(action);
    setNote(null);
    try {
      const at = Date.now();
      const signature = await client.owner.signMessage({ message: raetoMessage(client.signer, action, at) });
      const r = await fetch("/api/raeto", { method: "POST", cache: "no-store", headers: { "content-type": "application/json" }, body: JSON.stringify({ signer: client.signer, at, signature, action }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(typeof j.error === "string" ? j.error : "That didn't work. Try again.");
      if (action === "connect") return window.location.assign(j.url);
      await read();
      setNote("Disconnected. Your agents' AI runs on Nomad's again.");
    } catch (e) {
      setNote((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  if (!s || !s.ready) return null;
  const linked = !!s.linked && !s.broken;
  return (
    <section id="raeto" className={`acct-card${linked ? " tg-linked" : ""}`}>
      <div className="acct-between">
        <h2 className="acct-h3">Raeto</h2>
        {linked && <span className="tg-badge">Connected</span>}
      </div>
      {!linked ? (
        <>
          <p className="acct-body">Run your agents&apos; AI through Raeto on the model you pick, paid from your Raeto credits instead of your Nomad credits. You sign in on Raeto&apos;s own page and set there how much Nomad may spend.</p>
          {s.broken && <p className="acct-small">Raeto ended your last sign-in. Connect again to keep using it.</p>}
          {s.open === false && <p className="acct-small">Raeto isn&apos;t taking new connections from Nomad right now. Try again later.</p>}
          <button type="button" className="acct-secondary" onClick={() => act("connect")} disabled={!!busy || s.open === false}>
            {busy === "connect" ? "Opening Raeto..." : s.broken ? "Connect Raeto again" : "Connect Raeto"}
          </button>
        </>
      ) : (
        <>
          {s.balanceUsd !== null && s.balanceUsd !== undefined && (
            <div className="acct-between">
              <span className="acct-body">Raeto credits</span>
              <strong>${s.balanceUsd.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</strong>
            </div>
          )}
          {(s.agents ?? []).length ? (
            <>
              {(s.agents ?? []).map((a) => (
                <div key={a.id}>
                  <div className="acct-between">
                    <span className="acct-small">{a.name}</span>
                    <span className="acct-small">{modelLabel(a.model)}</span>
                  </div>
                  {a.runs > 0 && (
                    <p className="acct-small">
                      Last 7 days: {a.runs - a.viaNomad} of {a.runs} {a.runs === 1 ? "run" : "runs"} through Raeto
                      {a.viaNomad ? `, ${a.viaNomad} through Nomad's AI (charged to your credits)` : ""}.
                    </p>
                  )}
                </div>
              ))}
            </>
          ) : (
            <p className="acct-small">No agent uses it yet. Pick it under AI on an agent&apos;s card.</p>
          )}
          <button type="button" className="acct-quiet" onClick={() => act("disconnect")} disabled={!!busy}>
            {busy === "disconnect" ? "Disconnecting..." : "Disconnect Raeto"}
          </button>
        </>
      )}
      {note && <p className="acct-small">{note}</p>}
    </section>
  );
}
