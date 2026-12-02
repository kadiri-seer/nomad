"use client";
/**
 * Questions and feedback to the Nomad team. Sending and reading are signed (no prompt); nothing is fetched until the
 * person taps, so the page loads no slower. The team gets its inbox in the same card and answers there.
 */
import { useState } from "react";
import { FEEDBACK_MAX, feedbackMessage, feedbackPayload, type FeedbackAction, type FeedbackThread } from "@/lib/feedback/shared";
import type { Client } from "./types";

const when = (t: number) => {
  const d = new Date(t);
  return `${d.getUTCDate()} ${d.toLocaleString("en-GB", { month: "short", timeZone: "UTC" })}, ${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")} UTC`;
};
const short = (a: string) => `${a.slice(0, 6)}...${a.slice(-4)}`;
const STATUS = { open: "Waiting for an answer", answered: "Answered", closed: "Closed" } as const;

export function FeedbackCard({ client }: { client: Client }) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [mine, setMine] = useState<FeedbackThread[] | null>(null);
  const [inbox, setInbox] = useState<FeedbackThread[] | null>(null);
  const [tab, setTab] = useState<"mine" | "inbox">("mine");

  const call = async <T,>(action: FeedbackAction, fields: { text?: string; id?: string } = {}): Promise<T> => {
    const at = Date.now();
    const signature = await client.owner.signMessage({ message: feedbackMessage(action, feedbackPayload(fields), client.signer, at) });
    const r = await fetch("/api/feedback", { method: "POST", cache: "no-store", headers: { "content-type": "application/json" }, body: JSON.stringify({ signer: client.signer, at, signature, action, ...fields }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(typeof j.error === "string" ? j.error : "That didn't work. Try again.");
    return j as T;
  };
  const load = async () => {
    const j = await call<{ mine: FeedbackThread[]; team: boolean; inbox?: FeedbackThread[] }>("mine");
    setMine(j.mine);
    setInbox(j.team ? (j.inbox ?? []) : null);
  };
  const run = async (f: () => Promise<void>) => {
    setBusy(true);
    setNote(null);
    try {
      await f();
    } catch (e) {
      setNote((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const send = () =>
    run(async () => {
      await call("send", { text });
      setText("");
      setNote("Sent. The team's answer will show below, and in Telegram if you linked it.");
      await load();
    });

  const open = inbox?.filter((t) => t.status === "open").length ?? 0;

  return (
    <section className="acct-card">
      <h2 className="acct-h3">Questions and feedback</h2>
      <p className="acct-body">Stuck, or something not working the way you expect? Tell the Nomad team. We answer here, and in Telegram if you linked it.</p>
      <label className="acct-field">
        <span>Your message</span>
        <textarea value={text} onChange={(e) => setText(e.target.value)} rows={4} maxLength={FEEDBACK_MAX} placeholder="Like: my agent only holds. Am I doing something wrong?" />
      </label>
      <button type="button" className="acct-primary" disabled={busy || !text.trim()} onClick={send}>
        {busy ? "Sending..." : "Send to the team"}
      </button>
      {mine === null && (
        <button type="button" className="acct-quiet" disabled={busy} onClick={() => run(load)}>
          See your messages
        </button>
      )}
      {note && <p className="acct-small">{note}</p>}

      {mine !== null && (
        <>
          {inbox !== null && (
            <div className="review-tabs" role="tablist">
              <button type="button" role="tab" aria-selected={tab === "mine"} onClick={() => setTab("mine")}>
                Yours
              </button>
              <button type="button" role="tab" aria-selected={tab === "inbox"} onClick={() => setTab("inbox")}>
                Team inbox
                {open > 0 && <span className="review-count">{open}</span>}
              </button>
            </div>
          )}
          {tab === "inbox" && inbox !== null ? (
            <Threads list={inbox} team busy={busy} onReply={(id, t) => run(async () => (await call("answer", { id, text: t }), await load()))} onClose={(id) => run(async () => (await call("close", { id }), await load()))} />
          ) : (
            <Threads list={mine} busy={busy} onReply={(id, t) => run(async () => (await call("reply", { id, text: t }), await load()))} />
          )}
        </>
      )}
    </section>
  );
}

function Threads({ list, team, busy, onReply, onClose }: { list: FeedbackThread[]; team?: boolean; busy: boolean; onReply(id: string, text: string): void; onClose?(id: string): void }) {
  if (!list.length) return <p className="acct-small">{team ? "No messages yet." : "You haven't sent anything yet."}</p>;
  return (
    <div className="fb-threads">
      {list.map((t) => (
        <Thread key={t.id} t={t} team={team} busy={busy} onReply={onReply} onClose={onClose} />
      ))}
    </div>
  );
}

function Thread({ t, team, busy, onReply, onClose }: { t: FeedbackThread; team?: boolean; busy: boolean; onReply(id: string, text: string): void; onClose?(id: string): void }) {
  const [reply, setReply] = useState("");
  const first = t.posts[0]?.text ?? "";
  return (
    <details className="acct-details fb-thread" open={team ? t.status === "open" : t.status === "answered"}>
      <summary>
        <span className="fb-first">{first.length > 80 ? `${first.slice(0, 77)}...` : first}</span>
        <span className={`fb-status fb-${t.status}`}>
          {team ? `${short(t.account)}${t.via === "telegram" ? ", Telegram" : ""}. ` : ""}
          {STATUS[t.status]}
        </span>
      </summary>
      {t.posts.map((p, i) => (
        <div key={i} className={`fb-post fb-${p.by}`}>
          <span className="acct-small">{p.by === "team" ? "Nomad team" : team ? "Them" : "You"}, {when(p.at)}</span>
          <p>{p.text}</p>
        </div>
      ))}
      {t.status !== "closed" && (
        <>
          <label className="acct-field">
            <span>{team ? "Answer" : "Reply"}</span>
            <textarea value={reply} onChange={(e) => setReply(e.target.value)} rows={3} maxLength={FEEDBACK_MAX} />
          </label>
          <button
            type="button"
            className="acct-secondary"
            disabled={busy || !reply.trim()}
            onClick={() => {
              onReply(t.id, reply);
              setReply("");
            }}
          >
            {team ? "Send answer" : "Send reply"}
          </button>
          {team && onClose && (
            <button type="button" className="acct-quiet" disabled={busy} onClick={() => onClose(t.id)}>
              Close without answering
            </button>
          )}
        </>
      )}
    </details>
  );
}
