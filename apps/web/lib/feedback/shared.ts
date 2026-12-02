/** Questions and feedback to the Nomad team: shared by the account page and the server. */
import { keccak256, toBytes } from "viem";

export type FeedbackAction = "send" | "reply" | "mine" | "answer" | "close";

export type FeedbackPost = { at: number; by: "you" | "team"; text: string };
export type FeedbackThread = { id: string; account: string; at: number; last: number; status: "open" | "answered" | "closed"; posts: FeedbackPost[]; via?: "site" | "telegram" };

export const FEEDBACK_MAX = 2000;

/** What the sign-in wallet signs: the action, a hash of what it sends, the wallet and the time. */
export const feedbackMessage = (action: FeedbackAction, payload: string, signer: string, at: number) =>
  `Nomad feedback: ${action} ${keccak256(toBytes(payload))} by ${signer.toLowerCase()} at ${at}`;

/** The exact text hashed into the signature, from the fields sent. */
export const feedbackPayload = (p: { text?: string; id?: string }) => JSON.stringify({ text: p.text ?? "", id: p.id ?? "" });
