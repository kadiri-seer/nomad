import { describe, expect, it } from "vitest";
import { bureauLine } from "../../apps/web/lib/bureau/shared";
import { bureauCheck } from "../../apps/web/lib/server/bureau";

const answer = (status: number, body: unknown) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;

describe("Tokyo Futuro's Bureau work check", () => {
  it("reads an agent's check and says it plainly", async () => {
    const c = await bureauCheck("26287", answer(200, { exists: true, verdict: "registered", paidJobs: 0, paidFromOthers: 0, rejected: 0, feedbackEntries: 0, registered: "2026-11-21", asOf: "2026-12-11T12:37:29.000Z" }));
    expect(c).toMatchObject({ id: "26287", verdict: "registered", paidJobs: 0 });
    expect(bureauLine(c!)).toBe("Registered Nov 21, 2026. No paid jobs on Tokyo's job board yet.");
    expect(bureauLine({ ...c!, verdict: "paid_work", paidJobs: 7, paidFromOthers: 3, rejected: 1 })).toBe("Registered Nov 21, 2026. 7 paid jobs on Tokyo's job board, 3 from other hirers. 1 job rejected.");
    expect(bureauLine({ ...c!, verdict: "paid_work", paidJobs: 1, registered: null })).toBe("1 paid job on Tokyo's job board.");
    expect(bureauLine({ ...c!, verdict: "bulk_registration" })).toMatch(/holds many ids/);
    expect(bureauLine({ ...c!, verdict: "not_found" })).toBe("No agent with this id was found.");
  });

  it("shows nothing when the Bureau cannot answer, never a pass", async () => {
    expect(await bureauCheck("7622", answer(503, { exists: null, verdict: "unavailable", retry: true }))).toBeNull();
    expect(await bureauCheck("7622", answer(200, { verdict: "unavailable" }))).toBeNull();
    expect(await bureauCheck("7622", answer(200, { verdict: "great" }))).toBeNull();
    expect(await bureauCheck("7622", (async () => { throw new Error("down"); }) as unknown as typeof fetch)).toBeNull();
    expect(await bureauCheck("../x", answer(200, { verdict: "registered" }))).toBeNull();
  });

  it("asks only for the id it was given, on Tokyo's server", async () => {
    let asked = "";
    await bureauCheck("26287", (async (u: string) => ((asked = u), new Response("{}"))) as unknown as typeof fetch);
    expect(asked).toBe("https://agents.tokyofuturo.xyz/api/site/bureau/v1/agent?id=26287");
  });
});
