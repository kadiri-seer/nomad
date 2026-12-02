"use client";
/**
 * Telegram alerts: one tap signs (no prompt) for a t.me link holding a one-use code; opening it in Telegram links this
 * account's chat. Nothing is signed or fetched until the button is tapped, so the account page loads no slower.
 */
import { useState } from "react";
import { telegramMessage, type TelegramAction } from "@/lib/telegram/shared";
import type { Client } from "./types";

type Linking = { url: string; linked: boolean; minutes: number };

export function TelegramCard({ client }: { client: Client }) {
  const [busy, setBusy] = useState(false);
  const [link, setLink] = useState<Linking | null>(null);
  const [note, setNote] = useState<string | null>(null);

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
      setLink((await step("link")) as Linking);
    } catch (e) {
      setNote((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const unlink = async () => {
    setBusy(true);
    try {
      await step("unlink");
      setLink(null);
      setNote("Unlinked. Your agents won't message you in Telegram any more.");
    } catch (e) {
      setNote((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="acct-card">
      <h2 className="acct-h3">Telegram</h2>
      <p className="acct-body">Your agents message you when they trade, write a report or stop, with a summary every morning and news of your bounty hand-ins. From chat you can ask them about their choices, run, pause or resume them. Withdrawing and funding stay here.</p>
      {link ? (
        <>
          <a className="acct-primary acct-link-button" href={link.url} target="_blank" rel="noopener noreferrer">
            Open Telegram
          </a>
          <p className="acct-small">
            Tap Start in Telegram to finish. This link works once, for {link.minutes} minutes.
            {link.linked ? " This account is already linked to a chat: opening it moves your alerts to the new one." : ""}
          </p>
          {link.linked && (
            <button type="button" className="acct-quiet" onClick={unlink} disabled={busy}>
              Unlink Telegram
            </button>
          )}
        </>
      ) : (
        <button type="button" className="acct-secondary" onClick={start} disabled={busy}>
          {busy ? "Getting your link..." : "Get alerts in Telegram"}
        </button>
      )}
      {note && <p className="acct-small">{note}</p>}
    </section>
  );
}
