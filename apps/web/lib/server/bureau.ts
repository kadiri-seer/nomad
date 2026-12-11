import { BUREAU_API, type BureauCheck, type BureauVerdict } from "../bureau/shared";

const VERDICTS: BureauVerdict[] = ["paid_work", "registered", "bulk_registration", "not_found"];
const count = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);

/**
 * Reads the Bureau's check for one Robinhood Chain agent id. Null when the Bureau cannot answer (its "unavailable",
 * a timeout, anything unexpected): that says nothing about the agent, so nothing is shown rather than a pass.
 */
export async function bureauCheck(id: string, fetchFn: typeof fetch = fetch): Promise<BureauCheck | null> {
  if (!/^\d{1,12}$/.test(id)) return null;
  try {
    const r = await fetchFn(`${BUREAU_API}/v1/agent?id=${id}`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(6000), cache: "no-store" });
    if (!r.ok) return null;
    const j = (await r.json()) as Record<string, unknown>;
    const verdict = VERDICTS.find((v) => v === j.verdict);
    if (!verdict) return null;
    return {
      id,
      verdict,
      paidJobs: count(j.paidJobs),
      paidFromOthers: count(j.paidFromOthers),
      rejected: count(j.rejected),
      feedbackEntries: count(j.feedbackEntries),
      registered: typeof j.registered === "string" ? j.registered.slice(0, 32) : null,
      asOf: typeof j.asOf === "string" ? j.asOf.slice(0, 32) : null
    };
  } catch {
    return null;
  }
}
