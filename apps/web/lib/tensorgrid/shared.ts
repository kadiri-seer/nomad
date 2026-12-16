/**
 * TensorGrid for Nomad's hosted agents: pay-per-output jobs (text, images, market data) and a free contract check,
 * paid per run in USDG from the agent's own wallet, each with a receipt anchored on chain. https://docs.tensorgrid.run
 */
import { getAddress, type Address, type Hex } from "viem";

export const TENSORGRID_API = "https://api.tensorgrid.run";
/**
 * Where every TensorGrid run is paid (its x402 payTo on Robinhood Chain, read from a live quote on Dec 16, 2026). A
 * quote naming any other address is refused before anything is signed.
 */
export const TENSORGRID_PAY_TO: Address = getAddress("0x787b6dDE608ce1AF50789b39825234E398715b51");
/** The kinds of job agents may buy. Video, 3D, quantum and the adults-only "open" models are left out. */
export const TG_CATEGORIES = ["text", "image", "market-data"] as const;
/** Receipts kept on an agent (newest first), and free contract checks each agent may run a day. */
export const RECEIPTS_KEPT = 50;
export const CONTRACT_CHECKS_PER_DAY = 5;

/** One paid TensorGrid run, as kept on the agent and listed in its passport file. */
export type TgReceipt = {
  jobId: string;
  model: string;
  /** What it cost, in USDG. */
  usdg: string;
  /** The receipt's hash: anyone can check it at receiptCheckUrl(leaf). */
  leaf: Hex | null;
  paymentTx: Hex;
  at: number;
};

/** Anyone's check of a receipt: its on-chain anchor and fields, without the job or the payer. */
export const receiptCheckUrl = (leaf: string) => `${TENSORGRID_API}/api/v1/receipts/verify/${leaf}`;
