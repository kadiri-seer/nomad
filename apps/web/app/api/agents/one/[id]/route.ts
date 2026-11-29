/**
 * One agent: what anyone may see of it (GET), and its creator's own requests (POST, signed by the creator's Google
 * wallet, which owns the agent's wallet): see its moves, reports and holdings; pause, resume or set how often it runs;
 * read or change its instructions; let it pay Stoa services from its own wallet (a new grant that adds signing).
 */
import { keccak256, toHex, verifyMessage, type Hex } from "viem";
import { veninCheck } from "@/lib/server/venin-check";
import { json, rateLimited } from "@/lib/server/account-routes";
import { AgentApiError, agentEnv, applyPayGrant, ownerAgent, publicAgent } from "@/lib/server/agent-api";
import { hiresAction, ownerActionMessage, payGrantAction, RUN_EVERY_HOURS, validHires, type HireLimits } from "@/lib/agents/shared";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

export async function GET(_req: Request, ctx: Ctx) {
  const { id } = await ctx.params;
  const env = agentEnv();
  if (!env || !/^\d{1,30}$/.test(id)) return json({ error: "Not found." }, 404);
  const a = await env.store.get(id);
  if (!a) return json({ error: "Not found." }, 404);
  return json({ agent: publicAgent(a) });
}

export async function POST(req: Request, ctx: Ctx) {
  if (await rateLimited(req, "agent-owner", 30)) return json({ error: "Too many requests. Wait a minute." }, 429);
  const { id } = await ctx.params;
  const env = agentEnv();
  if (!env || !/^\d{1,30}$/.test(id)) return json({ error: "Not found." }, 404);
  const a = await env.store.get(id);
  if (!a) return json({ error: "Not found." }, 404);
  let b: {
    action?: string;
    at?: number;
    signature?: string;
    runEveryHours?: number;
    instructions?: string;
    hires?: { perDay?: unknown; maxUsd?: unknown } | null;
    deferredAction?: unknown;
    sessionEntityId?: unknown;
    sessionDeadline?: unknown;
  };
  try {
    b = await req.json();
  } catch {
    return json({ error: "Not JSON." }, 400);
  }
  const text = typeof b.instructions === "string" ? b.instructions.replace(/\r\n/g, "\n").trim() : "";
  let hires: HireLimits | null = null;
  if (b.action === "hires") {
    try {
      hires = validHires(b.hires);
    } catch (e) {
      return json({ error: (e as Error).message }, 400);
    }
  }
  const action =
    b.action === "pause" || b.action === "resume"
      ? b.action
      : b.action === "schedule" && (RUN_EVERY_HOURS as readonly number[]).includes(Number(b.runEveryHours))
        ? `run every ${Number(b.runEveryHours)} hours`
        : b.action === "read"
          ? "read instructions"
          : b.action === "view"
            ? "view"
          : b.action === "instructions"
            ? `set instructions ${keccak256(toHex(text))}`
            : b.action === "hires"
              ? hiresAction(hires)
              : b.action === "pay-grant" && typeof b.deferredAction === "string"
                ? payGrantAction(b.deferredAction)
                : null;
  if (!action) return json({ error: "Unknown change." }, 400);
  const at = Number(b.at);
  if (!Number.isFinite(at) || Math.abs(Date.now() - at) > 10 * 60_000) return json({ error: "The signature is too old. Try again." }, 400);
  const ok = typeof b.signature === "string" && (await verifyMessage({ address: a.signer, message: ownerActionMessage(id, action, at), signature: b.signature as Hex }).catch(() => false));
  if (!ok) return json({ error: "Only the agent's creator can change it." }, 403);
  // A change is made once per signature: one seen in transit cannot be sent again to undo or repeat it.
  if (b.action !== "read" && b.action !== "view" && !(await env.store.lock(`owner-sig:${keccak256(b.signature as Hex)}`, 15 * 60))) return json({ error: "That signature was used already. Try again." }, 409);
  // Its instructions are private: only its creator reads or changes them. A Trader follows Nomad's rules instead.
  if (b.action === "read") return json({ instructions: a.instructions ?? "" });
  if (b.action === "view") return json({ agent: ownerAgent(a), moves: await env.store.moves(id, 30), positions: await env.store.positions(id) });
  if (b.action === "pay-grant") {
    try {
      const next = applyPayGrant(a, b);
      await env.store.save(next);
      await env.store.addMove(id, { at: Date.now(), text: "Its creator let it pay Stoa services from its own wallet. Its next operation sets that up on chain." });
      return json({ agent: ownerAgent(next) });
    } catch (e) {
      if (e instanceof AgentApiError) return json({ error: e.message }, e.status);
      throw e;
    }
  }
  if (b.action === "instructions") {
    if (a.template === "trader") return json({ error: "A Trader follows Nomad's trading rules and has no instructions to edit." }, 400);
    if (a.template === "blank" && !text) return json({ error: "Instructions must be 1 to 4,000 characters." }, 400);
    if (text.length > 4000) return json({ error: "Instructions must be 1 to 4,000 characters." }, 400);
    if (text && (await veninCheck(`agents/${id}/instructions.md`, text)).planted > 0) return json({ error: "Venin found hidden orders in these instructions, so they were not saved." }, 400);
    if (text) a.instructions = text;
    else delete a.instructions;
    await env.store.save(a);
    await env.store.addMove(id, { at: Date.now(), text: "Its creator changed its instructions." });
    return json({ agent: ownerAgent(a) });
  }
  if (b.action === "hires") {
    if (hires) a.hires = hires;
    else delete a.hires;
    await env.store.save(a);
    await env.store.addMove(id, { at: Date.now(), text: hires ? `Its creator let it hire Zero Lux agents: up to ${hires.perDay} a day, at most ${hires.maxUsd} USDG each, from credits.` : "Its creator turned hiring off." });
    return json({ agent: ownerAgent(a) });
  }
  const now = Date.now();
  if (b.action === "pause") {
    a.status = "paused";
    await env.store.unschedule(id);
    await env.store.addMove(id, { at: now, text: "Paused by its creator." });
  } else if (b.action === "resume") {
    a.status = "active";
    await env.store.schedule(id, now);
    await env.store.addMove(id, { at: now, text: "Resumed by its creator. Its next run is within 15 minutes." });
  } else {
    a.runEveryHours = Number(b.runEveryHours);
    if (a.status === "active") await env.store.schedule(id, Math.min(now + a.runEveryHours * 3_600_000, (a.lastRunAt ?? now) + a.runEveryHours * 3_600_000));
    await env.store.addMove(id, { at: now, text: `Now runs every ${a.runEveryHours} hours.` });
  }
  await env.store.save(a);
  return json({ agent: ownerAgent(a) });
}
