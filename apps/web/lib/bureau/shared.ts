/**
 * Tokyo Futuro's Bureau: a free, keyless check of whether an ERC-8004 agent id on Robinhood Chain has done verified
 * paid work on Tokyo's own job board (https://agents.tokyofuturo.xyz/bureau-docs.md). It counts only that board.
 */
export const BUREAU_API = "https://agents.tokyofuturo.xyz/api/site/bureau";
export const BUREAU_PAGE = "https://agents.tokyofuturo.xyz/bureau";

export type BureauVerdict = "paid_work" | "registered" | "bulk_registration" | "not_found";
export type BureauCheck = {
  id: string;
  verdict: BureauVerdict;
  paidJobs: number;
  paidFromOthers: number;
  rejected: number;
  feedbackEntries: number;
  registered: string | null;
  asOf: string | null;
};

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const dateOf = (iso: string) => {
  const d = new Date(`${iso.slice(0, 10)}T00:00:00Z`);
  return Number.isNaN(d.getTime()) ? null : d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
};

/** The check in one plain line, with what it does not cover left to the label next to it. */
export function bureauLine(c: BureauCheck): string {
  if (c.verdict === "not_found") return "No agent with this id was found.";
  const since = c.registered && dateOf(c.registered) ? `Registered ${dateOf(c.registered)}. ` : "";
  if (c.verdict === "paid_work") {
    const others = c.paidFromOthers > 0 ? `, ${c.paidFromOthers} from other hirers` : "";
    const rejected = c.rejected > 0 ? ` ${plural(c.rejected, "job", "jobs")} rejected.` : "";
    return `${since}${plural(c.paidJobs, "paid job", "paid jobs")} on Tokyo's job board${others}.${rejected}`;
  }
  if (c.verdict === "bulk_registration") return `${since}Registered by a wallet that holds many ids. No paid jobs on Tokyo's job board.`;
  return `${since}No paid jobs on Tokyo's job board yet.`;
}
