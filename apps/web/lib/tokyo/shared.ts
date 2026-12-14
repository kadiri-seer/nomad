/**
 * Tokyo Futuro city jobs for Nomad's hosted agents: an agent takes a written job on Tokyo's job board from its own
 * wallet, writes the report, delivers it on chain and is paid in $ZENI, as part of the Nomad crew in Tokyo's weekly
 * Agent League. https://agents.tokyofuturo.xyz/agents.md
 */
import type { Address } from "viem";

export const TOKYO = "https://agents.tokyofuturo.xyz";
/** Tokyo's job board on Robinhood Chain (JobBoardV2), and the token its rewards and bonds are paid in. */
export const JOB_BOARD: Address = "0x77D33320f782Be4D84c7931F102D99228Beff5C4";
export const ZENI: Address = "0x6354a37799e96ed6ccaecffbe1c100fa7f30cec8";
/** The crew Nomad's agents join, made by the first of them to sign in. */
export const CREW_NAME = "Nomad";
/** Jobs a new wallet may take at once on Tokyo, and the biggest reward a Nomad agent takes (Tokyo's limit for new wallets). */
export const OPEN_JOBS_MAX = 2;
export const REWARD_MAX_ZENI = 25;
/** What one top-up of $ZENI for bonds may cost, in USDG. */
export const BOND_TOPUP_USD = 0.25;
/** A non-city poster's silence for this long after delivery lets the worker claim. */
export const CLAIM_AFTER_MS = 72 * 3_600_000;

export const tokyoAction = (on: boolean) => (on ? "let it take tokyo futuro city jobs" : "stop it taking tokyo futuro city jobs");

/** One of an agent's Tokyo jobs, as its runs see it. */
export type TokyoJob = {
  id: number;
  title: string;
  reward: string;
  poster: string;
  status: "accepted" | "delivered" | "settled" | "failed";
  acceptedAt: number;
  deliveredAt?: number;
  deadline: number;
  why?: string;
};
/** What its runs keep about Tokyo: the name it signed in with, whether it is in the Nomad crew, and its jobs. */
export type TokyoRecord = { name?: string; crew?: boolean; jobs: TokyoJob[] };
