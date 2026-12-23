/** What a team member signs to read Nomad's stats, and the stats as a few plain lines. */
import type { NomadStats } from "../server/stats";

export const statsMessage = (signer: string, at: number) => `Nomad stats\nSigner: ${signer.toLowerCase()}\nAt: ${at}`;

export function statsLines(s: NomadStats): string[] {
  const a = s.agents;
  const u = s.users;
  return [
    `Users: ${u.total} accounts in total (${u.usedGasSponsorOnChain} have made an action on chain)`,
    `Signed in: ${u.signedInSinceDec19} people since Dec 19, ${u.signedInLast7d} in the last 7 days`,
    `Active: ${s.accounts.peopleToday} people today, ${s.accounts.peopleYesterday} yesterday`,
    `Creators: ${s.creators.total} (${s.creators.new7d} new this week)`,
    `Agents: ${a.total} (${a.active} active, ${a.paused} paused), ${a.new7d} new this week, ${a.ran24h} ran today`,
    `Kinds: ${Object.entries(a.byKind).map(([k, n]) => `${n} ${k}`).join(", ") || "none"}`,
    `Paid help on: ${a.paidHelpOn}; pay from own wallet: ${a.payFromOwnWallet}`,
    `TensorGrid jobs paid: ${a.tensorGridJobsPaid}; Raeto AI: ${a.aiThroughRaeto}; borrowing: ${a.borrowingOn}; Tokyo jobs: ${a.tokyoJobsOn}`,
    `Linked: ${s.accounts.telegramLinked} Telegram, ${s.accounts.robinhoodLinked} Robinhood, ${s.accounts.coinbaseLinked} Coinbase (${a.tradingCoinbase} agents trading it), ${s.accounts.binanceLinked} Binance (${a.tradingBinance} trading), ${s.accounts.ibkrLinked} IBKR (${a.workingIbkr} agents), ${s.accounts.publicLinked} Public (${a.tradingPublic} trading), ${s.accounts.raetoLinked} Raeto`,
    `Feedback threads: ${s.feedbackThreads}`
  ];
}
