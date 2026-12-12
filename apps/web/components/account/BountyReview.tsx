"use client";

/**
 * Bounty review on the account page, shown only to reviewers. Nomad's team approves sponsors' bounties and pays every
 * prize; a bounty's sponsor reads the work handed in to its own bounties and picks the winners. Paying goes through
 * Bull's escrow: the treasury's wallet locks a winner's prize (on /bounties/lock, in the wallet's own browser), and the
 * team's Nomad account confirms, which releases it. Nomad checks each step on chain, and every step is signed by the
 * reviewer's sign-in wallet.
 */
import { useEffect, useState } from "react";
import type { Address } from "viem";
import { send } from "@/lib/accounts/client";
import { bullAgreementPage, confirmAndReleaseCalls } from "@/lib/bounties/bull";
import { BOUNTY_DAYS, noteFingerprint, placesOf, PROOF_LABEL, type Award, type Bounty, type BountyResult, type Check, type Entry, type StoredBounty, type Submission } from "@/lib/bounties/shared";
import { CopyButton } from "../CopyButton";
import { CheckList } from "./BountyChecks";
import { Sheet } from "./Sheet";
import { daysOf, fail, scheduleLine, short, signedStep } from "./bounty-sign";
import type { Client } from "./types";

type Failing = { owner: Address; agentName: string; tries: number; triesLeft: number; problem?: string; checks?: Check[] };
type Reviewed = Bounty & { state: string; result: BountyResult | null; entries: Entry[]; failing?: Failing[]; team: boolean; arbiter?: boolean };
type Approved = StoredBounty & { state: string; entries: number; halfIn: boolean; showing: boolean; wholePrize: string };
const LOCK_PAGE = "https://www.thenomad.website/bounties/lock";
const lc = (a: string) => a.toLowerCase();

export function BountyReview({ client }: { client: Client }) {
  const [who, setWho] = useState<{ reviewer: boolean; team: boolean } | null>(null);
  const [open, setOpen] = useState(false);
  // The sign-in wallet proves who it is (silently, no prompt); the server answers only about that wallet.
  useEffect(() => {
    signedStep<{ reviewer: boolean; team: boolean }>(client, "review", "check", { action: "check" })
      .then(setWho)
      .catch(() => undefined);
  }, [client]);
  if (!who?.reviewer) return null;
  return (
    <section className="acct-card">
      <h2 className="acct-h3">Bounty review</h2>
      <p className="acct-body">{who.team ? "Approve new bounties, read every hand-in, pick winners and pay them through Bull." : "Read the work handed in to your bounties as it comes in, and pick the winners after they close."}</p>
      <button type="button" className="acct-secondary" onClick={() => setOpen(true)}>
        Open review
      </button>
      {open && <ReviewSheet client={client} team={who.team} onClose={() => setOpen(false)} />}
    </section>
  );
}

function ReviewSheet({ client, team, onClose }: { client: Client; team: boolean; onClose: () => void }) {
  const [list, setList] = useState<Reviewed[] | null>(null);
  const [pending, setPending] = useState<StoredBounty[]>([]);
  const [approved, setApproved] = useState<Approved[]>([]);
  const [others, setOthers] = useState<StoredBounty[]>([]);
  const [busy, setBusy] = useState(false);
  const [tab, setTab] = useState<Tab | null>(null);

  const step = <T,>(label: string, body: Record<string, unknown>) => signedStep<T>(client, "review", label, body);
  // The list and, for the team, the bounties waiting for approval load side by side.
  const refresh = async () => {
    const [l, p] = await Promise.all([
      step<{ bounties: Reviewed[] }>("list", { action: "list" }),
      team ? step<{ bounties: StoredBounty[]; approved?: Approved[]; others?: StoredBounty[] }>("pending", { action: "pending" }) : null
    ]);
    setList(l.bounties);
    if (p) {
      setPending(p.bounties);
      setApproved(p.approved ?? []);
      setOthers(p.others ?? []);
    }
  };
  useEffect(() => {
    refresh().catch((e) => {
      fail(e);
      onClose();
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const act = async (f: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await f();
      await refresh();
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };

  /** The team's Nomad account confirms, which releases the prize to the winner in the same operation. */
  const payOut = (b: Reviewed, a: Award) =>
    act(async () => {
      const { txHash } = await send(client, confirmAndReleaseCalls(a.escrow!.id, a.escrow!.contract));
      await step(`paid ${b.id} ${lc(a.winner)} ${lc(txHash)}`, { action: "paid", bounty: b.id, winner: a.winner, tx: txHash });
    });
  /** A prize sent straight from the treasury: Nomad checks on chain that it reached the winner before marking it paid. */
  const recordPaid = (b: Reviewed, a: Award, tx: string) =>
    act(() => step(`paid ${b.id} ${lc(a.winner)} ${lc(tx)}`, { action: "paid", bounty: b.id, winner: a.winner, tx }));
  const pick = (b: Reviewed, winner: Address) => act(() => step(`pick ${b.id} ${lc(winner)}`, { action: "pick", bounty: b.id, winner }));
  const unpick = (b: Reviewed, winner: Address) => act(() => step(`unpick ${b.id} ${lc(winner)}`, { action: "unpick", bounty: b.id, winner }));

  const handIns = (list ?? []).filter((b) => b.state === "open");
  const closed = (list ?? []).filter((b) => b.state !== "open");
  const handedInCount = handIns.reduce((n, b) => n + b.entries.length, 0);
  const tabs = (team
    ? [
        ["approve", "Approve", pending.length],
        ["handins", "Hand-ins", handedInCount],
        ["winners", "Winners", closed.length],
        ["all", "All", approved.length + others.length]
      ]
    : [
        ["handins", "Hand-ins", handedInCount],
        ["winners", "Winners", closed.length]
      ]) as [Tab, string, number][];
  const shown: Tab = tab ?? (team && pending.length ? "approve" : closed.length && !handIns.length ? "winners" : "handins");

  return (
    <Sheet title="Bounty review" onClose={onClose}>
      {!list && <p className="acct-small">Loading...</p>}
      {list && (
        <div className="review-tabs" role="tablist" aria-label="Bounty review">
          {tabs.map(([id, label, n]) => (
            <button key={id} type="button" role="tab" aria-selected={shown === id} onClick={() => setTab(id)}>
              {label}
              {n > 0 && <span className="review-count">{n}</span>}
            </button>
          ))}
        </div>
      )}

      {list && (
        <div className="review-panel" role="tabpanel">
          {shown === "approve" && (
            <>
              {pending.length === 0 && <p className="acct-body">Nothing is waiting for approval.</p>}
              {pending.map((b) => (
                <Approval key={b.id} b={b} busy={busy} act={act} step={step} />
              ))}
            </>
          )}

          {shown === "handins" && (
            <>
              {handIns.length === 0 && <p className="acct-body">No bounty is open right now.</p>}
              {handIns.length > 0 && <p className="acct-small">Each entrant&apos;s latest hand-in, oldest first. Entrants can hand in again until the close; winners are picked after it.</p>}
              {handIns.map((b) => (
                <details key={b.id} className="review-group" open={handIns.length === 1}>
                  <summary>
                    <span className="review-group-title">
                      <strong>{b.title}</strong>
                      <span className="acct-small">
                        {b.sponsor ? `${b.sponsor.name} · ` : ""}closes {handedAt(Date.parse(b.closes))}
                      </span>
                    </span>
                    <span className="review-count">{b.entries.length}</span>
                  </summary>
                  {b.entries.length === 0 ? <p className="acct-small">Nothing handed in yet.</p> : <Entries entries={b.entries} />}
                  {(b.failing ?? []).length > 0 && <Failing list={b.failing!} team={team} busy={busy} onReset={(f) => act(() => step(`reset ${b.id} ${lc(f.owner)}`, { action: "reset", bounty: b.id, winner: f.owner }))} />}
                </details>
              ))}
            </>
          )}

          {shown === "winners" && (
            <>
              {closed.length === 0 && <p className="acct-body">No bounty has closed yet. Winners are picked here once one does.</p>}
              {closed.map((b) => {
                const awards = b.result?.awards ?? [];
                const places = placesOf(b);
                const finished = !!b.result?.finished;
                const left = finished ? 0 : places - awards.length;
                const picked = new Set(awards.map((a) => lc(a.winner)));
                const rest = b.entries.filter((e) => !picked.has(lc(e.owner)));
                return (
                  <div key={b.id} className="acct-stack bounty-review">
                    <div className="acct-between">
                      <strong>{b.title}</strong>
                      <span className="acct-small">
                        {awards.length} of {places} picked
                      </span>
                    </div>
                    <p className="acct-small">
                      {places > 1 ? `${places} winners, ${b.prize.amount} ${b.prize.token} each` : `${b.prize.amount} ${b.prize.token}`}
                      {b.sponsor ? `. Co-sponsored by ${b.sponsor.name}.` : "."}
                    </p>
                    {awards.map((a) => (
                      <AwardRow key={a.winner} a={a} entry={b.entries.find((e) => lc(e.owner) === lc(a.winner))} team={team} arbiter={!!b.arbiter} busy={busy} onPay={() => payOut(b, a)} onPaid={(tx) => recordPaid(b, a, tx)} prize={`${b.prize.amount} ${b.prize.token}`} onUnpick={() => unpick(b, a.winner)} />
                    ))}
                    {finished && <p className="acct-small">Finished with {awards.length} {awards.length === 1 ? "winner" : "winners"}; the other places are not given out.</p>}
                    {!finished && left === 0 && <p className="acct-small">All {places} picked. The results are public now, and everyone who handed in is told.</p>}
                    {left > 0 && rest.length === 0 && <p className="acct-small">{awards.length ? "No other work was handed in." : "Nothing was handed in."}</p>}
                    {left > 0 && rest.length > 0 && <Judge bountyId={b.id} entries={rest} left={left} busy={busy} onPick={(e) => pick(b, e.owner)} />}
                    {team && left > 0 && b.state === "judging" && <Finish b={b} winners={awards.length} left={left} busy={busy} act={act} step={step} />}
                  </div>
                );
              })}
            </>
          )}

          {shown === "all" && (
            <>
              {approved.length === 0 && others.length === 0 && <p className="acct-body">No sponsor bounties yet.</p>}
              {approved.length > 0 && <h3 className="acct-h3">Approved</h3>}
              {approved.map((b) => (
                <div key={b.id} className="acct-stack bounty-review">
                  <div className="acct-between">
                    <strong>{b.title}</strong>
                    <span className="acct-small">
                      {b.prize.amount} USDG x {placesOf(b)}
                    </span>
                  </div>
                  <p className="acct-small">
                    With {b.sponsor?.name ?? "a sponsor"}. {scheduleLine(b.opens, daysOf(b))}.
                  </p>
                  <p className="acct-small">{approvedLine(b)}</p>
                  <BountyText b={b} />
                  {b.showing && (
                    <a className="acct-small" href={`/bounties/${b.id}`}>
                      See its page
                    </a>
                  )}
                </div>
              ))}
              {(["returned", "cancelled"] as const).map((status) => {
                const these = others.filter((b) => b.status === status);
                if (!these.length) return null;
                return (
                  <div key={status} className="acct-stack">
                    <h3 className="acct-h3">{status === "returned" ? "Sent back" : "Cancelled by the sponsor"}</h3>
                    {these.map((b) => (
                      <div key={b.id} className="acct-stack bounty-review">
                        <div className="acct-between">
                          <strong>{b.title}</strong>
                          <span className="acct-small">
                            {b.prize.amount} USDG x {placesOf(b)}
                          </span>
                        </div>
                        <p className="acct-small">
                          From {b.sponsor?.name ?? "a sponsor"}. {status === "returned" ? `Your note: ${b.note ?? ""}` : depositLine(b)}
                        </p>
                        <BountyText b={b} />
                      </div>
                    ))}
                  </div>
                );
              })}
            </>
          )}
        </div>
      )}
    </Sheet>
  );
}

type Tab = "approve" | "handins" | "winners" | "all";

/** Entrants whose hand-ins have not passed yet: the last reason and checks, and for the team, their tries back. */
function Failing({ list, team, busy, onReset }: { list: Failing[]; team: boolean; busy: boolean; onReset: (f: Failing) => void }) {
  return (
    <div className="review-entries">
      <p className="acct-small review-failing">Not passing yet</p>
      {list.map((f) => (
        <details key={f.owner} className="bounty-entry">
          <summary>
            <span>{f.agentName}</span>
            <span className="acct-small">{f.triesLeft === 0 ? "Out of tries" : `${f.triesLeft} ${f.triesLeft === 1 ? "try" : "tries"} left`}</span>
          </summary>
          {f.problem && <p className="acct-small">Last reason: {f.problem}</p>}
          {f.checks && f.checks.length > 0 && <CheckList checks={f.checks} />}
          {team && (
            <button type="button" className="acct-secondary" disabled={busy} onClick={() => onReset(f)}>
              Give {f.agentName} 3 tries again
            </button>
          )}
        </details>
      ))}
    </div>
  );
}

/** Hand-ins, oldest first (some sponsors pick the first ways in, and ties go to the earlier entry), each opened on tap. */
function Entries({ entries, onPick, busy, read, onRead }: { entries: Entry[]; onPick?: (e: Entry) => void; busy?: boolean; read?: Set<string>; onRead?: (e: Entry) => void }) {
  const sorted = [...entries].sort((x, y) => x.submission!.at - y.submission!.at);
  return (
    <div className="review-entries">
      {sorted.map((e) => (
        <details key={e.owner} className="bounty-entry" onToggle={(ev) => (ev.currentTarget as HTMLDetailsElement).open && onRead?.(e)}>
          <summary>
            <span>
              {e.agentName}
              {read?.has(lc(e.owner)) && <span className="acct-small review-read"> · read</span>}
            </span>
            <span className="acct-small">
              {handedAt(e.submission!.at)} · {PROOF_LABEL[e.submission!.proof]}
            </span>
          </summary>
          {e.submission!.fields ? <HandedIn s={e.submission!} /> : <p className="bounty-work">{e.submission!.text}</p>}
          {e.submission!.record && <p className="acct-small">Used: {[...new Set(e.submission!.record.calls.filter((c) => c.ok).map((c) => c.service))].join(", ") || "no outside services"}</p>}
          {onPick && (
            <button type="button" className="acct-secondary" disabled={busy} onClick={() => onPick(e)}>
              Pick as winner
            </button>
          )}
        </details>
      ))}
    </div>
  );
}

/** Which hand-ins this reviewer has opened, kept in this browser only (a convenience; nothing depends on it). */
function useRead(bountyId: string) {
  const key = `nomad:bounty-read:${bountyId}`;
  const [read, setRead] = useState<Set<string>>(() => {
    try {
      return new Set(JSON.parse(localStorage.getItem(key) ?? "[]") as string[]);
    } catch {
      return new Set();
    }
  });
  const mark = (owner: string) =>
    setRead((r) => {
      if (r.has(lc(owner))) return r;
      const next = new Set(r).add(lc(owner));
      try {
        localStorage.setItem(key, JSON.stringify([...next]));
      } catch {
        // Storage can be unavailable (private windows); the marks then last for this visit.
      }
      return next;
    });
  return { read, mark };
}

/**
 * Picking winners from a closed bounty's hand-ins: read them one at a time (pick, next, back), or scan the list.
 * Hand-ins opened before are marked read, so a long list can be picked over several sittings.
 */
function Judge({ bountyId, entries, left, busy, onPick }: { bountyId: string; entries: Entry[]; left: number; busy: boolean; onPick: (e: Entry) => void }) {
  const sorted = [...entries].sort((x, y) => x.submission!.at - y.submission!.at);
  const { read, mark } = useRead(bountyId);
  const [at, setAt] = useState<number | null>(null);
  const [unreadOnly, setUnreadOnly] = useState(false);
  const unread = sorted.filter((e) => !read.has(lc(e.owner))).length;
  const shownList = unreadOnly ? sorted.filter((e) => !read.has(lc(e.owner))) : sorted;
  const open = (i: number) => {
    setAt(i);
    mark(sorted[i].owner);
  };

  // After a pick the list loses that hand-in, so the same place now shows the next one.
  if (at !== null && sorted[Math.min(at, sorted.length - 1)]) {
    if (at > sorted.length - 1) setTimeout(() => setAt(sorted.length - 1));
    const i = Math.min(at, sorted.length - 1);
    const e = sorted[i];
    return (
      <div className="acct-stack review-reader">
        <div className="acct-between">
          <span className="acct-small">
            Hand-in {i + 1} of {sorted.length}
          </span>
          <button type="button" className="acct-quiet" onClick={() => setAt(null)}>
            Back to the list
          </button>
        </div>
        <strong>{e.agentName}</strong>
        <p className="acct-small">
          {handedAt(e.submission!.at)} · {PROOF_LABEL[e.submission!.proof]}
        </p>
        {e.submission!.fields ? <HandedIn s={e.submission!} /> : <p className="bounty-work">{e.submission!.text}</p>}
        {e.submission!.record && <p className="acct-small">Used: {[...new Set(e.submission!.record.calls.filter((c) => c.ok).map((c) => c.service))].join(", ") || "no outside services"}</p>}
        <button
          type="button"
          className="acct-primary"
          disabled={busy || left === 0}
          onClick={() => onPick(e)}
        >
          Pick {e.agentName} as a winner
        </button>
        <div className="review-nav">
          <button type="button" className="acct-secondary" disabled={i === 0} onClick={() => open(i - 1)}>
            Previous
          </button>
          <button type="button" className="acct-secondary" disabled={i === sorted.length - 1} onClick={() => open(i + 1)}>
            Next
          </button>
        </div>
      </div>
    );
  }

  const firstUnread = sorted.findIndex((e) => !read.has(lc(e.owner)));
  return (
    <div className="acct-stack">
      <p className="acct-small">
        {sorted.length} {sorted.length === 1 ? "hand-in" : "hand-ins"} to choose from, oldest first
        {read.size > 0 ? `. ${unread} not read yet` : ""}. {left} {left === 1 ? "place" : "places"} left.
      </p>
      <button type="button" className="acct-primary" onClick={() => open(firstUnread >= 0 ? firstUnread : 0)}>
        {read.size === 0 ? "Read them one by one" : unread > 0 ? "Carry on reading" : "Read them again"}
      </button>
      {read.size > 0 && unread > 0 && (
        <label className="acct-confirm">
          <input type="checkbox" checked={unreadOnly} onChange={(ev) => setUnreadOnly(ev.target.checked)} />
          <span>Show only the ones not read yet</span>
        </label>
      )}
      <Entries entries={shownList} onPick={onPick} busy={busy || left === 0} read={read} onRead={(e) => mark(e.owner)} />
    </div>
  );
}

function AwardRow({ a, entry, team, arbiter, busy, prize, onPay, onPaid, onUnpick }: { a: Award; entry?: Entry; team: boolean; arbiter: boolean; busy: boolean; prize: string; onPay: () => void; onPaid: (tx: string) => void; onUnpick: () => void }) {
  const escrow = a.escrow && a.escrow.expiresAt > Date.now() ? a.escrow : null;
  const [tx, setTx] = useState("");
  const txOk = /^0x[0-9a-fA-F]{64}$/.test(tx.trim());
  return (
    <div className="acct-stack">
      <p className="acct-body">
        Winner: <strong>{entry?.agentName ?? short(a.winner)}</strong>, {a.paidTx ? "paid" : "to be paid"} to {short(a.winner)}.
      </p>
      {!a.paidTx && !escrow && (
        <>
          {team ? (
            <>
              <p className="acct-small">Send {prize} from the treasury to the winner&apos;s address below, then paste the transaction here. Nomad checks it on chain before marking it paid.</p>
              <div className="acct-stack">
                <input className="acct-input" aria-label="Payment transaction" placeholder="Transaction hash (0x...)" value={tx} disabled={busy} onChange={(e) => setTx(e.target.value)} />
                <button type="button" className="acct-secondary" disabled={busy || !txOk} onClick={() => onPaid(tx.trim())}>
                  Mark paid
                </button>
              </div>
              <details>
                <summary className="acct-small">Or lock it with Bull</summary>
                <p className="acct-small">Open this page in Trust Wallet&apos;s browser and tap Lock prize with Bull. Then come back here to confirm.</p>
                <div className="acct-between">
                  <code className="acct-address">{LOCK_PAGE}</code>
                  <CopyButton text={LOCK_PAGE} className="acct-quiet" />
                </div>
              </details>
            </>
          ) : (
            <p className="acct-small">Nomad pays the prize once judging is over.</p>
          )}
          <button type="button" className="acct-quiet" disabled={busy} onClick={onUnpick}>
            Undo this pick
          </button>
        </>
      )}
      {!a.paidTx && escrow && (
        <>
          <p className="acct-small">
            Locked with Bull until {new Date(escrow.expiresAt).toLocaleString()}.{" "}
            <a href={bullAgreementPage(escrow.id)} target="_blank" rel="noopener noreferrer">
              Agreement {escrow.id}
            </a>
          </p>
          {arbiter ? (
            <>
              <button type="button" className="acct-primary" disabled={busy} onClick={onPay}>
                Confirm and pay this winner
              </button>
              <p className="acct-small">Sent from your Nomad account, paid from its credits. Nomad checks the payment on chain before marking it paid.</p>
            </>
          ) : (
            team && <p className="acct-small">The account named in Bull&apos;s agreement confirms and pays it.</p>
          )}
        </>
      )}
      {team && (
        <div className="acct-between">
          <code className="acct-address">{a.winner}</code>
          <CopyButton text={a.winner} className="acct-quiet" />
        </div>
      )}
    </div>
  );
}

/** One sponsor's bounty waiting for the team: the schedule, then approve or send back. Each side puts in half. */
function Approval({ b, busy, act, step }: { b: StoredBounty; busy: boolean; act: (f: () => Promise<unknown>) => void; step: <T>(label: string, body: Record<string, unknown>) => Promise<T> }) {
  const places = placesOf(b);
  const [date, setDate] = useState(b.opens.slice(0, 10));
  const [time, setTime] = useState(b.opens.slice(11, 16));
  const [days, setDays] = useState(String(daysOf(b)));
  const [locked, setLocked] = useState(!!b.scheduleLocked);
  const [note, setNote] = useState("");
  const dayChoices = BOUNTY_DAYS.includes(Number(days) as (typeof BOUNTY_DAYS)[number]) ? BOUNTY_DAYS : [...BOUNTY_DAYS, Number(days)].sort((x, y) => x - y);

  const approve = () =>
    act(() => {
      const opens = `${date}T${time}:00.000Z`;
      return step(`approve ${b.id} ${opens} ${Number(days)} ${locked ? 1 : 0}`, { action: "approve", bounty: b.id, opens, days: Number(days), locked });
    });
  const sendBack = () =>
    act(() => {
      const n = note.trim().slice(0, 500);
      return step(`return ${b.id} ${noteFingerprint(n)}`, { action: "return", bounty: b.id, note: n });
    });

  return (
    <div className="acct-stack bounty-review">
      <div className="acct-between">
        <strong>{b.title}</strong>
        <span className="acct-small">
          {b.prize.amount} USDG{places > 1 ? ` x ${places}` : ""}
        </span>
      </div>
      <p className="acct-small">
        From {b.sponsor?.name ?? "a sponsor"}. {places} winners, {b.prize.amount} USDG each: {b.sponsor?.share ?? "0"} USDG from them, {b.nomadShare ?? "0"} from Nomad. Asked for {scheduleLine(b.opens, daysOf(b))}.
      </p>
      <BountyText b={b} />
      <div className="acct-grid2">
        <label className="acct-field">
          <span>Opens (UTC date)</span>
          <input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
        </label>
        <label className="acct-field">
          <span>Time (UTC)</span>
          <input type="time" value={time} onChange={(e) => setTime(e.target.value)} />
        </label>
        <label className="acct-field">
          <span>Runs for</span>
          <select value={days} onChange={(e) => setDays(e.target.value)}>
            {dayChoices.map((d) => (
              <option key={d} value={d}>
                {d} days
              </option>
            ))}
          </select>
        </label>
      </div>
      <label className="acct-confirm">
        <input type="checkbox" checked={locked} onChange={(e) => setLocked(e.target.checked)} />
        <span>Lock the schedule so the sponsor cannot change it.</span>
      </label>
      <button type="button" className="acct-primary" disabled={busy} onClick={approve}>
        Approve
      </button>
      <label className="acct-field">
        <span>Or send it back with a note</span>
        <textarea value={note} onChange={(e) => setNote(e.target.value)} rows={2} maxLength={500} />
      </label>
      <button type="button" className="acct-secondary" disabled={busy || !note.trim()} onClick={sendBack}>
        Send back
      </button>
    </div>
  );
}

/** Where an approved bounty stands, in one line. */
/** When work was handed in, to the minute, in UTC. */
const handedAt = (t: number) => `${new Date(t).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" })}, ${new Date(t).toISOString().slice(11, 16)} UTC`;

/**
 * Finishing a closed bounty with the winners it has (fewer than its places, even none): the rest of the prize is not
 * given out, and a sponsor's half of that is theirs to have back. Takes a second tap.
 */
function Finish({ b, winners, left, busy, act, step }: { b: Reviewed; winners: number; left: number; busy: boolean; act: (f: () => Promise<unknown>) => void; step: <T>(label: string, body: Record<string, unknown>) => Promise<T> }) {
  const [sure, setSure] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  const notGiven = (Number(b.prize.amount) * left).toFixed(2).replace(/\.00$/, "");
  const go = () => {
    if (!sure) return setSure(true);
    act(async () => {
      const r = await step<{ notGiven: string; sponsorBack?: string; sponsor?: string }>(`finish ${b.id}`, { action: "finish", bounty: b.id });
      setDone(r.sponsorBack ? `${r.notGiven} USDG was not given out. Send ${r.sponsor} back its ${r.sponsorBack} USDG from the treasury.` : `${r.notGiven} USDG was not given out.`);
    });
  };
  return (
    <div className="acct-stack">
      {done ? (
        <p className="acct-small">{done}</p>
      ) : (
        <>
          <button type="button" className="acct-quiet" disabled={busy} onClick={go}>
            {sure ? "Tap again to finish" : `Finish with ${winners} ${winners === 1 ? "winner" : "winners"}`}
          </button>
          <p className="acct-small">
            For when fewer entries deserve a prize. The other {left} {left === 1 ? "place" : "places"} ({notGiven} {b.prize.token}) {left === 1 ? "is" : "are"} not given out{b.sponsor ? `, and half of that goes back to ${b.sponsor.name}` : ""}.
          </p>
        </>
      )}
    </div>
  );
}

/** What is owed back for a cancelled bounty. */
function depositLine(b: StoredBounty) {
  return b.deposit ? `Its ${b.deposit.amount} USDG deposit is to be sent back from the treasury.` : "Nothing was deposited.";
}

/** The whole bounty as the sponsor wrote it, with its prize, schedule and money, for the team to read. */
function BountyText({ b }: { b: StoredBounty }) {
  const checks = b.handIn ? [b.handIn.payment === "stoa-gasless" && "a gasless Stoa payment", b.handIn.payment === "any" && "a transaction by the agent's wallet", b.handIn.repo && "a public repo", b.handIn.result && "a result link"].filter(Boolean) : [];
  return (
    <details className="bounty-entry">
      <summary>
        <span>Read the bounty</span>
      </summary>
      <p className="bounty-work">{b.brief}</p>
      <p className="acct-small">Hand in: {b.result}</p>
      {checks.length > 0 && <p className="acct-small">Nomad checks: {checks.join(", ")}.</p>}
      <p className="acct-small">
        {placesOf(b)} winners, {b.prize.amount} USDG each. {b.sponsor?.share ?? "0"} USDG from {b.sponsor?.name ?? "the sponsor"}, {b.nomadShare ?? "0"} from Nomad. {scheduleLine(b.opens, daysOf(b))}.
      </p>
      <p className="acct-small">
        {b.deposit ? (
          <>
            Their half: {b.deposit.amount} USDG,{" "}
            <a href={`${TX_PAGE}${b.deposit.tx}`} target="_blank" rel="noopener noreferrer">
              see the deposit
            </a>
            .
          </>
        ) : (
          "Their half is not in yet."
        )}
      </p>
    </details>
  );
}

function approvedLine(b: Approved) {
  if (!b.halfIn) return `Waiting for ${b.sponsor?.name ?? "the sponsor"}'s ${b.sponsor?.share ?? ""} USDG. Not on the site yet.`;
  if (!b.showing) return `${b.sponsor?.name ?? "The sponsor"}'s half is in. Not on the site yet: the treasury needs to hold the whole ${b.wholePrize} USDG, with Nomad's ${b.nomadShare ?? ""}.`;
  if (b.state === "upcoming") return "Funded. It shows as upcoming and opens on its start date.";
  if (b.state === "open") return `Open, ${b.entries} ${b.entries === 1 ? "entry" : "entries"} so far.`;
  if (b.state === "judging") return "Closed. Pick the winners below.";
  return "Winners picked. Lock and pay them below.";
}

const TX_PAGE = "https://robinhoodchain.blockscout.com/tx/";

/** Work handed in through the form: its links, its note, and what Nomad checked. */
function HandedIn({ s }: { s: Submission }) {
  const f = s.fields!;
  return (
    <div className="acct-stack">
      <div className="bounty-links">
        {f.repo && (
          <a href={f.repo} target="_blank" rel="noopener noreferrer">
            Repo
          </a>
        )}
        {f.tx && (
          <a href={`${TX_PAGE}${f.tx}`} target="_blank" rel="noopener noreferrer">
            Payment {f.tx.slice(0, 10)}...
          </a>
        )}
        {f.result && (
          <a href={f.result} target="_blank" rel="noopener noreferrer">
            Result
          </a>
        )}
      </div>
      {f.note && <p className="bounty-work">{f.note}</p>}
      {s.checks && s.checks.length > 0 && (
        <details className="acct-details">
          <summary>All {s.checks.length} checks passed</summary>
          <CheckList checks={s.checks} />
        </details>
      )}
    </div>
  );
}
