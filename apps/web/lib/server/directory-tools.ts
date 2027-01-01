/**
 * Public APIs from the directory (lib/directory) for Nomad's hosted agents: only keyless APIs with at most 60
 * operations, and of those only GET operations that aren't named like payments or transfers, up to 12. The API's
 * file must be exactly the one Nomad checked (same SHA-256); the agent-ready form is kept for a day.
 */
import { parseSpecText, readOperations, readSpec, inputSchema, MAX_OPENAPI_TOOLS } from "@nomad/migration/openapi";
import type { RedisLike } from "../redis";
import { directoryApi, type DirectoryApi } from "../directory";
import type { Listing } from "./listings";

const CACHE = (id: string) => `nomad:dir-tools:${id}`;
const MONEYISH = /(swap|buy|sell|trade|order|pay|stake|lend|borrow|mint|burn|deposit|withdraw|transfer|send|bet|bid|launch|execute|sign|approve|claim|bridge|redeem|fund|purchase|checkout)/i;

/** Whether hosted agents can use a directory API at all. */
export const agentReady = (d: DirectoryApi | null): d is DirectoryApi => !!d && !d.auth && d.ops <= MAX_OPENAPI_TOOLS && d.reads > 0;

export async function directoryListing(redis: RedisLike, id: string, fetchImpl: typeof fetch = fetch): Promise<Listing | null> {
  const d = directoryApi(id);
  if (!agentReady(d)) return null;
  const cached = (await redis.cmd(["GET", CACHE(d.id)]).catch(() => null)) as string | null;
  if (cached) {
    try {
      return JSON.parse(cached) as Listing;
    } catch {
      // Build it again.
    }
  }
  let text: string | null = null;
  for (const u of [d.url, d.mirror]) {
    try {
      const r = await fetchImpl(u, { redirect: "error", signal: AbortSignal.timeout(15_000) });
      const t = r.ok ? await r.text() : "";
      const { createHash } = await import("node:crypto");
      if (t && createHash("sha256").update(t).digest("hex") === d.sha256) {
        text = t;
        break;
      }
    } catch {
      // Try the mirror.
    }
  }
  if (!text) return null;
  const spec = readSpec(parseSpecText(text), d.url, text);
  const reads = new Set(readOperations(spec.operations).filter((n) => !MONEYISH.test(n)));
  const ops = spec.operations.filter((o) => reads.has(o.name)).slice(0, 12);
  if (!ops.length) return null;
  const now = Date.now();
  const l: Listing = {
    manifest: { nomad: 1, id: d.id, name: d.title.slice(0, 40), description: (d.description || d.title).slice(0, 200), website: spec.base, server: { openapi: d.url }, tools: ops.map((o) => ({ name: o.name, does: o.summary })) },
    domain: d.key.split(":")[0],
    addedAt: now,
    checkedAt: now,
    status: "listed",
    checks: { kind: "openapi", openapi: { hash: spec.hash, base: spec.base, title: spec.title, operations: spec.operations.length, read: [...reads] } },
    agentTools: ops.map((o) => {
      const schema = inputSchema(o);
      return { name: o.name, description: o.summary, inputSchema: JSON.stringify(schema).length < 8000 ? schema : { type: "object" }, op: o, base: spec.base };
    })
  };
  await redis.cmd(["SET", CACHE(d.id), JSON.stringify(l), "EX", "86400"]).catch(() => undefined);
  return l;
}
