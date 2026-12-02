/**
 * Questions and feedback to the Nomad team, signed by the account's sign-in wallet. An account sends, replies to and
 * reads its own threads; Nomad's team also gets the inbox, answers and closes.
 */
import { getAddress, isAddress, verifyMessage, type Hex } from "viem";
import { REVIEWERS } from "@/lib/bounties/list";
import { feedbackMessage, feedbackPayload, type FeedbackAction } from "@/lib/feedback/shared";
import { json, rateLimited } from "@/lib/server/account-routes";
import { mainAccountOf } from "@/lib/server/agent-exec";
import { feedback, FeedbackError } from "@/lib/server/feedback";
import { telegramNotifier } from "@/lib/server/telegram-env";
import { redisFromEnv } from "@/lib/redis";

export const dynamic = "force-dynamic";

const ACTIONS: FeedbackAction[] = ["send", "reply", "mine", "answer", "close"];

export async function POST(req: Request) {
  if (await rateLimited(req, "feedback", 30)) return json({ error: "Too many requests. Wait a minute." }, 429);
  const redis = redisFromEnv();
  if (!redis) return json({ error: "Storage is not connected on this site." }, 503);
  let b: { signer?: string; at?: number; signature?: string; action?: string; text?: string; id?: string };
  try {
    b = await req.json();
  } catch {
    return json({ error: "Not JSON." }, 400);
  }
  const action = b.action as FeedbackAction;
  if (!ACTIONS.includes(action)) return json({ error: "Unknown action." }, 400);
  if (typeof b.signer !== "string" || !isAddress(b.signer, { strict: false })) return json({ error: "signer is not an address." }, 400);
  const at = Number(b.at);
  if (!Number.isFinite(at) || Math.abs(Date.now() - at) > 10 * 60_000) return json({ error: "The signature is too old. Try again." }, 400);
  const signer = getAddress(b.signer);
  const message = feedbackMessage(action, feedbackPayload({ text: b.text, id: b.id }), signer, at);
  if (!(typeof b.signature === "string" && (await verifyMessage({ address: signer, message, signature: b.signature as Hex }).catch(() => false))))
    return json({ error: "The signature does not match." }, 403);
  const account = getAddress(await mainAccountOf(signer));
  const team = REVIEWERS.some((r) => [signer, account].some((a) => a.toLowerCase() === r.toLowerCase()));
  const notify = telegramNotifier(redis);
  const f = feedback({ redis, now: () => Date.now(), team: REVIEWERS, ...(notify ? { notify } : {}) });
  try {
    if (action === "send") return json({ thread: await f.send(account, b.text) });
    if (action === "reply") return json({ thread: await f.reply(account, b.id, b.text) });
    if (action === "mine") return json({ mine: await f.mine(account), team, ...(team ? { inbox: await f.inbox() } : {}) });
    if (!team) return json({ error: "Only the Nomad team can do that." }, 403);
    if (action === "answer") return json({ thread: await f.answer(b.id, b.text) });
    return json({ thread: await f.close(b.id) });
  } catch (e) {
    if (e instanceof FeedbackError) return json({ error: e.message }, e.status);
    throw e;
  }
}
