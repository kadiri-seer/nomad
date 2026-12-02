"use client";
/**
 * Telegram alerts. Whether this account is linked is read without signing, so the page loads no slower. Linking
 * signs (no prompt) for a t.me link holding a one-use code; after it is opened, the card checks every few seconds
 * and shows the link as soon as Telegram confirms it.
 */
import { useCallback, useEffect, useState } from "react";
import { telegramMessage, type TelegramAction } from "@/lib/telegram/shared";
import type { Client } from "./types";

type Status = { linked: boolean; ready: boolean; bot?: string | null };

export function TelegramCard({ client, account }: { client: Client; account: string }) {
  const [status, setStatus] = useState<Status | null>(null);
  const [busy, setBusy] = useState(false);
  const [link, setLink] = useState<{ url: string; minutes: number } | null>(null);
  const [waiting, setWaiting] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  const read = useCallback(async () => {
    const r = await fetch(`/api/telegram/link?account=${account}`, { cache: "no-store" });
    const j = (await r.json().catch(() => null)) as Status | null;
    if (r.ok && j) setStatus(j);
    return r.ok && j ? j : null;
  }, [account]);
  useEffect(() => {
    read().catch(() => undefined);
  }, [read]);

  // After "Open Telegram": check every 3 seconds, for as long as the link works, until Telegram confirms it.
  useEffect(() => {
    if (!waiting) return;
    const until = Date.now() + (link?.minutes ?? 10) * 60_000;
    const t = setInterval(async () => {
      const s = await read().catch(() => null);
      if (s?.linked || Date.now() > until) {
        setWaiting(false);
        if (s?.linked) {
          setLink(null);
          setNote(null);
        }
      }
    }, 3000);
    return () => clearInterval(t);
  }, [waiting, link, read]);

  const step = async (action: TelegramAction) => {
    const at = Date.now();
    const signature = await client.owner.signMessage({ message: telegramMessage(client.signer, action, at) });
    const r = await fetch("/api/telegram/link", { method: "POST", cache: "no-store", headers: { "content-type": "application/json" }, body: JSON.stringify({ signer: client.signer, at, signature, action }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(typeof j.error === "string" ? j.error : "That didn't work. Try again.");
    return j;
  };
  const start = async () => {
    setBusy(true);
    setNote(null);
    try {
      const j = (await step("link")) as { url: string; minutes: number };
      setLink({ url: j.url, minutes: j.minutes });
    } catch (e) {
      setNote((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const unlink = async () => {
    setBusy(true);
    setNote(null);
    try {
      await step("unlink");
      setStatus((s) => (s ? { ...s, linked: false } : s));
      setNote("Unlinked. Your agents won't message you in Telegram any more.");
    } catch (e) {
      setNote((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  if (status && !status.ready) return null;
  const linked = !!status?.linked && !link;

  return (
    <section className={`acct-card${linked ? " tg-linked" : ""}`}>
      <div className="acct-between">
        <h2 className="acct-h3">Telegram</h2>
        {linked && <span className="tg-badge">Linked</span>}
      </div>
      {linked ? (
        <>
          <p className="acct-body">Your agents message you in Telegram when they trade, write a report or stop, with a summary every morning. Ask, run, pause or resume them from there.</p>
          {status?.bot && (
            <a className="acct-secondary acct-link-button" href={`https://t.me/${status.bot}`} target="_blank" rel="noopener noreferrer">
              Open the Nomad bot
            </a>
          )}
          <button type="button" className="acct-quiet" onClick={unlink} disabled={busy}>
            {busy ? "Unlinking..." : "Unlink Telegram"}
          </button>
        </>
      ) : link ? (
        <>
          <p className="acct-body">Open Telegram and tap Start to finish linking.</p>
          <a className="acct-primary acct-link-button" href={link.url} target="_blank" rel="noopener noreferrer" onClick={() => setWaiting(true)}>
            Open Telegram
          </a>
          <p className="acct-small">{waiting ? "Waiting for Telegram... this updates by itself once you tap Start." : `This link works once, for ${link.minutes} minutes.`}</p>
        </>
      ) : (
        <>
          <p className="acct-body">Your agents message you when they trade, write a report or stop, with a summary every morning and news of your bounty hand-ins. From chat you can ask them about their choices, run, pause or resume them. Withdrawing and funding stay here.</p>
          <button type="button" className="acct-secondary" onClick={start} disabled={busy}>
            {busy ? "Getting your link..." : "Get alerts in Telegram"}
          </button>
        </>
      )}
      {note && <p className="acct-small">{note}</p>}
    </section>
  );
}
