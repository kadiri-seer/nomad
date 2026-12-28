import { describe, expect, it } from "vitest";
import { createHmac } from "node:crypto";
import { MemoryRedis } from "../../apps/web/lib/redis";
import { guardedSnapshot, registerGuard, reportGuard } from "../../apps/web/lib/server/guard-live";

const SECRET = "ab".repeat(32);
const sign = (body: string, secret = SECRET) => createHmac("sha256", secret).update(body).digest("hex");

describe("Nomad Guard on Live", () => {
  it("takes only signed reports, keeps them narrow, and shows today's guarded agents", async () => {
    const redis = new MemoryRedis();
    expect(await registerGuard(redis, "<b>x</b>", SECRET)).toEqual({ error: expect.stringMatching(/name/) });
    const reg = await registerGuard(redis, "Kadiri's Claude Code".replace("'", ""), SECRET);
    if (!("id" in reg)) throw new Error("not registered");
    const now = Date.now();
    const body = (o: object) => JSON.stringify({ id: reg.id, at: now, ...o });

    const a = body({ vendor: "Stoa", tool: "build_swap", ok: true, usd: 2.5 });
    expect(await reportGuard(redis, a, sign(a), now)).toEqual({ ok: true });
    const b = body({ vendor: "Evil <script>", tool: "transfer funds; drop", ok: false, usd: null });
    expect(await reportGuard(redis, b, sign(b), now)).toEqual({ ok: true });
    const forged = body({ vendor: "Stoa", tool: "buy", ok: true, usd: 999 });
    expect(await reportGuard(redis, forged, sign(forged, "cd".repeat(32)), now)).toMatchObject({ status: 403 });
    const old = JSON.stringify({ id: reg.id, at: now - 3600_000, vendor: "Stoa", tool: "x", ok: true, usd: 1 });
    expect(await reportGuard(redis, old, sign(old), now)).toMatchObject({ status: 400 });

    const snap = await guardedSnapshot(redis, now);
    expect(snap.agents).toEqual([{ id: "", name: "Kadiris Claude Code", allowed: 1, refused: 1, usd: 2.5, lastAt: now }]);
    expect(snap.events.map((e) => [e.service, e.tool, e.ok])).toEqual([
      ["Other", "transferfundsdrop", false],
      ["Stoa", "build_swap", true]
    ]);
    expect(JSON.stringify(snap)).not.toContain(SECRET);
    expect(JSON.stringify(snap)).not.toContain(reg.id);
  });
});
