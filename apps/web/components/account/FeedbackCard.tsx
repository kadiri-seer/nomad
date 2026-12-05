"use client";
/**
 * Questions and feedback to the Nomad team. Sending and reading are signed (no prompt); nothing is fetched until the
 * person taps, so the page loads no slower. The team gets its inbox in the same card and answers there.
 */
import { useEffect, useState } from "react";
import { FEEDBACK_MAX, feedbackMessage, feedbackPayload, type FeedbackAction, type FeedbackThread } from "@/lib/feedback/shared";
import type { Client } from "./types";

const when = (t: number) => {
  const d = new Date(t);
  return `${d.getUTCDate()} ${d.toLocaleString("en-GB", { month: "short", timeZone: "UTC" })}, ${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")} UTC`;
};
const short = (a: string) => `${a.slice(0, 6)}...${a.slice(-4)}`;

export function FeedbackCard({ client }: { client: Client }) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [mine, setMine] = useState<FeedbackThread[] | null>(null);
  const [inbox, setInbox] = useState<FeedbackThread[] | null>(null);
  const [tab, setTab] = useState<"mine" | "inbox">("inbox");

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

  const waiting = inbox?.filter((t) => t.status === "open").length ?? 0;
  // Opened from a notice's link (…/account#feedback): bring this card into view.
  useEffect(() => {
    if (window.location.hash === "#feedback") document.getElementById("feedback")?.scrollIntoView({ block: "start" });
  }, []);

  return (
    <section className="acct-card" id="feedback">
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
          {busy ? "Opening..." : "See your messages"}
        </button>
      )}
      {note && <p className="acct-small">{note}</p>}

      {mine !== null && (
        <>
          {inbox !== null && (
            <div className="review-tabs" role="tablist">
              <button type="button" role="tab" aria-selected={tab === "inbox"} onClick={() => setTab("inbox")}>
                Team inbox
                {waiting > 0 && <span className="review-count">{waiting}</span>}
              </button>
              <button type="button" role="tab" aria-selected={tab === "mine"} onClick={() => setTab("mine")}>
                Yours
              </button>
            </div>
          )}
          {tab === "inbox" && inbox !== null ? (
            <Inbox
              list={inbox}
              busy={busy}
              onRefresh={() => run(load)}
              onAnswer={(id, t) => run(async () => (await call("answer", { id, text: t }), await load()))}
              onClose={(id) => run(async () => (await call("close", { id }), await load()))}
            />
          ) : (
            <Mine list={mine} busy={busy} onReply={(id, t) => run(async () => (await call("reply", { id, text: t }), await load()))} />
          )}
        </>
      )}
    </section>
  );
}

/** "5 min ago", "3 h ago", "2 days ago", then the date. */
const ago = (t: number) => {
  const m = Math.max(0, Math.round((Date.now() - t) / 60_000));
  if (m < 1) return "just now";
  if (m < 60) return `${m} min ago`;
  if (m < 24 * 60) return `${Math.round(m / 60)} h ago`;
  if (m < 7 * 24 * 60) return `${Math.round(m / 1440)} day${Math.round(m / 1440) > 1 ? "s" : ""} ago`;
  return when(t).replace(/, .*$/, "");
};
/** The newest thing the other side said: what the row shows. */
const latest = (t: FeedbackThread, from: "you" | "team") => [...t.posts].reverse().find((p) => p.by === from) ?? t.posts[t.posts.length - 1];
const FILTERS = [
  { key: "open", label: "Waiting" },
  { key: "answered", label: "Answered" },
  { key: "closed", label: "Closed" }
] as const;

/** The team's inbox: one filter at a time, each person's threads together, one conversation open at a time. */
function Inbox({ list, busy, onRefresh, onAnswer, onClose }: { list: FeedbackThread[]; busy: boolean; onRefresh(): void; onAnswer(id: string, text: string): void; onClose(id: string): void }) {
  const [filter, setFilter] = useState<FeedbackThread["status"]>(list.some((t) => t.status === "open") ? "open" : "answered");
  const [openId, setOpenId] = useState<string | null>(null);
  const shown = list.filter((t) => t.status === filter).sort((a, b) => b.last - a.last);
  const people = new Map<string, FeedbackThread[]>();
  for (const t of shown) people.set(t.account, [...(people.get(t.account) ?? []), t]);
  const count = (k: FeedbackThread["status"]) => list.filter((t) => t.status === k).length;
  return (
    <div className="fb-inbox">
      <div className="fb-bar">
        <div className="fb-filters" role="tablist" aria-label="Show">
          {FILTERS.map((f) => (
            <button key={f.key} type="button" role="tab" aria-selected={filter === f.key} onClick={() => (setFilter(f.key), setOpenId(null))}>
              {f.label} <span>{count(f.key)}</span>
            </button>
          ))}
        </div>
        <button type="button" className="fb-refresh" disabled={busy} onClick={onRefresh}>
          {busy ? "..." : "Refresh"}
        </button>
      </div>
      {!shown.length && <p className="acct-small">{filter === "open" ? "Nothing waiting. All caught up." : "Nothing here."}</p>}
      {[...people.entries()].map(([account, threads]) => (
        <section key={account} className="fb-person">
          <header className="fb-person-head">
            <span className="fb-who">{short(account)}</span>
            <span className="fb-meta">
              {threads.some((t) => t.via === "telegram") ? "Telegram · " : ""}
              {threads.length > 1 ? `${threads.length} conversations` : "1 conversation"}
            </span>
          </header>
          {threads.map((t) => (
            <Row key={t.id} t={t} side="you" open={openId === t.id} onToggle={() => setOpenId(openId === t.id ? null : t.id)}>
              <Conversation t={t} team />
              {t.status !== "closed" && <Answer busy={busy} label="Answer" onSend={(text) => onAnswer(t.id, text)} onClose={() => onClose(t.id)} />}
            </Row>
          ))}
        </section>
      ))}
    </div>
  );
}

/** An account's own threads, newest first, one open at a time. */
function Mine({ list, busy, onReply }: { list: FeedbackThread[]; busy: boolean; onReply(id: string, text: string): void }) {
  const [openId, setOpenId] = useState<string | null>(list.find((t) => t.status === "answered")?.id ?? null);
  if (!list.length) return <p className="acct-small">You haven&apos;t sent anything yet.</p>;
  return (
    <div className="fb-inbox">
      {[...list]
        .sort((a, b) => b.last - a.last)
        .map((t) => (
          <Row key={t.id} t={t} side={t.status === "answered" ? "team" : "you"} open={openId === t.id} onToggle={() => setOpenId(openId === t.id ? null : t.id)}>
            <Conversation t={t} />
            {t.status !== "closed" && <Answer busy={busy} label="Reply" onSend={(text) => onReply(t.id, text)} />}
          </Row>
        ))}
    </div>
  );
}

/** One conversation as a row: the newest line, when, and its state. Opens in place. */
function Row({ t, side, open, onToggle, children }: { t: FeedbackThread; side: "you" | "team"; open: boolean; onToggle(): void; children: React.ReactNode }) {
  const p = latest(t, side);
  return (
    <div className={`fb-row${open ? " fb-row-open" : ""}`}>
      <button type="button" className="fb-row-head" aria-expanded={open} onClick={onToggle}>
        <span className={`fb-dot fb-${t.status}`} aria-hidden />
        <span className="fb-preview">{p.text}</span>
        <span className="fb-when">
          {ago(t.last)}
          {t.posts.length > 1 ? ` · ${t.posts.length} messages` : ""}
        </span>
      </button>
      {open && <div className="fb-body">{children}</div>}
    </div>
  );
}

function Conversation({ t, team }: { t: FeedbackThread; team?: boolean }) {
  return (
    <div className="fb-convo">
      {t.posts.map((p, i) => (
        <div key={i} className={`fb-bubble fb-${p.by}`}>
          <span className="fb-by">
            {p.by === "team" ? "Nomad team" : team ? short(t.account) : "You"} · {when(p.at)}
          </span>
          <p>{p.text}</p>
        </div>
      ))}
    </div>
  );
}

function Answer({ busy, label, onSend, onClose }: { busy: boolean; label: string; onSend(text: string): void; onClose?(): void }) {
  const [text, setText] = useState("");
  return (
    <div className="fb-answer">
      <textarea aria-label={label} value={text} onChange={(e) => setText(e.target.value)} rows={4} maxLength={FEEDBACK_MAX} placeholder={`${label}...`} />
      <div className="fb-answer-actions">
        {onClose && (
          <button type="button" className="acct-quiet" disabled={busy} onClick={onClose}>
            Close without answering
          </button>
        )}
        <button
          type="button"
          className="acct-secondary"
          disabled={busy || !text.trim()}
          onClick={() => {
            onSend(text);
            setText("");
          }}
        >
          {label === "Answer" ? "Send answer" : "Send reply"}
        </button>
      </div>
    </div>
  );
}
