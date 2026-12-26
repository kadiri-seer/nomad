/** Temporary: what Liquid's Co-Invest servers publish for sign-in. Reads only; removed once the build is planned. */
import { json, rateLimited } from "@/lib/server/account-routes";

export const dynamic = "force-dynamic";
const HOSTS = ["https://coinvest-computer.liquid.trade", "https://coinvest.liquid.trade"];
const PATHS = ["/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-protected-resource", "/.well-known/oauth-authorization-server", "/.well-known/openid-configuration"];

export async function GET(req: Request) {
  if (await rateLimited(req, "liquid-check", 5)) return json({ error: "Too many requests." }, 429);
  const out: Record<string, unknown> = {};
  const get = async (url: string, init?: RequestInit) => {
    const r = await fetch(url, { ...init, cache: "no-store", redirect: "manual", signal: AbortSignal.timeout(12_000), headers: { "user-agent": "Nomad/1.0", accept: "application/json, text/event-stream", ...(init?.headers ?? {}) } }).catch((e) => ({ error: String(e) }) as const);
    if ("error" in r) return r;
    return { status: r.status, auth: r.headers.get("www-authenticate"), location: r.headers.get("location"), body: (await r.text()).slice(0, 1800) };
  };
  for (const h of HOSTS) {
    for (const p of PATHS) out[`${h}${p}`] = await get(`${h}${p}`);
    out[`${h}/mcp POST`] = await get(`${h}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "nomad", version: "1.0" } } }) });
  }
  return json(out);
}
