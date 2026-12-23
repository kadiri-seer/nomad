/**
 * A creator's Raeto link, for their agents' AI. GET, without signing: whether it is connected, its balance, and which
 * agents run on it. POST, signed by their sign-in wallet: connect (returns Raeto's sign-in page) or disconnect (Nomad
 * forgets the sign-in, and those agents go back to Nomad's AI).
 */
import { getAddress, isAddress, keccak256, verifyMessage, type Hex } from "viem";
import { json, rateLimited } from "@/lib/server/account-routes";
import { bindSignIn } from "@/lib/server/sign-in-guard";
import { agentEnv } from "@/lib/server/agent-api";
import { mainAccountOf } from "@/lib/server/agent-exec";
import { raetoAccounts } from "@/lib/server/raeto-account";
import { raetoMessage, type RaetoAction } from "@/lib/raeto/shared";
import { WEBSITE } from "@/lib/site";

export const dynamic = "force-dynamic";
const on = () => process.env.AGENT_RAETO !== "off";

export async function GET(req: Request) {
  if (await rateLimited(req, "raeto-status", 60)) return json({ error: "Too many requests. Wait a minute." }, 429);
  const env = agentEnv();
  if (!env || !on()) return json({ ready: false });
  const account = new URL(req.url).searchParams.get("account") ?? "";
  if (!isAddress(account, { strict: false })) return json({ error: "account is not an address." }, 400);
  const owner = getAddress(account);
  const raeto = raetoAccounts({ redis: env.redis, secret: env.secret });
  const [status, agents, client] = await Promise.all([raeto.status(owner), env.store.ofOwner(owner), raeto.client(raeto.redirectFor(process.env.NOMAD_SITE_URL?.trim() || WEBSITE))]);
  // For each agent on Raeto: its runs in the last 7 days, and how many of them went through Nomad's AI instead.
  const weekAgo = Date.now() - 7 * 86_400_000;
  const onRaeto = await Promise.all(
    agents
      .filter((a) => a.raeto)
      .map(async (a) => {
        const runs = (await env.store.runs(a.id, 50).catch(() => [])).filter((r) => r.startedAt >= weekAgo && r.ai);
        return { id: a.id, name: a.name, model: a.raeto!.model, runs: runs.length, viaNomad: runs.filter((r) => r.ai!.via === "nomad").length };
      })
  );
  return json({ ready: true, open: client.ok, ...(client.ok ? {} : { closedWhy: client.error }), ...status, agents: onRaeto });
}

export async function POST(req: Request) {
  if (await rateLimited(req, "raeto", 20)) return json({ error: "Too many tries. Wait a minute." }, 429);
  const env = agentEnv();
  if (!env || !on()) return json({ error: "Raeto isn't switched on here yet." }, 503);
  let b: { signer?: string; at?: number; signature?: string; action?: string };
  try {
    b = await req.json();
  } catch {
    return json({ error: "Not JSON." }, 400);
  }
  if (b.action !== "connect" && b.action !== "disconnect") return json({ error: "Unknown request." }, 400);
  const action: RaetoAction = b.action;
  if (typeof b.signer !== "string" || !isAddress(b.signer, { strict: false })) return json({ error: "signer is not an address." }, 400);
  const at = Number(b.at);
  if (!Number.isFinite(at) || Math.abs(Date.now() - at) > 10 * 60_000) return json({ error: "The signature is too old. Try again." }, 400);
  const signer = getAddress(b.signer);
  const ok = typeof b.signature === "string" && (await verifyMessage({ address: signer, message: raetoMessage(signer, action, at), signature: b.signature as Hex }).catch(() => false));
  if (!ok) return json({ error: "The signature does not match." }, 403);
  if (!(await env.store.lock(`owner-sig:${keccak256(b.signature as Hex)}`, 15 * 60))) return json({ error: "That signature was used already. Try again." }, 409);
  const account = getAddress(await mainAccountOf(signer));
  const raeto = raetoAccounts({ redis: env.redis, secret: env.secret });
  if (action === "connect") {
    try {
      const url = await raeto.start(account, raeto.redirectFor(process.env.NOMAD_SITE_URL?.trim() || WEBSITE));
      return bindSignIn(json({ url }), "raeto", url);
    } catch (e) {
      return json({ error: (e as Error).message }, 502);
    }
  }
  await raeto.unlink(account);
  for (const a of await env.store.ofOwner(account)) {
    if (!a.raeto) continue;
    delete a.raeto;
    await env.store.save(a);
    await env.store.addMove(a.id, { at: Date.now(), text: "Its creator disconnected Raeto, so its AI runs on Nomad's again, charged to their credits." });
  }
  return json({ linked: false });
}
