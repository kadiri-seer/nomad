/**
 * Tools from listed projects for Nomad's hosted agents, when a creator chooses them (up to 3 projects an agent).
 *
 * Only what the site's check offered for agents: keyless hosted servers, and among their tools only those the project
 * declared as not moving money, named like a read, and marked read-only by the server itself (lib/server/listings.ts).
 * Every answer is capped, checked by Venin and withheld when it holds planted instructions, and stays data: nothing
 * here signs, sends or spends, and the runner's own checks decide every trade.
 */
import { mcpClient } from "./mcp";
import { callOperation } from "@nomad/migration/openapi";
import { geminiSchema, MAX_TOOL_ANSWER_CHARS, type ExtraTool } from "./agent-tools";
import type { Listing } from "./listings";

type Venin = (path: string, text: string) => Promise<number>;

export function listingTools(listings: (Listing | null)[], deps: { venin: Venin; fetchImpl?: typeof fetch }): ExtraTool[] {
  const out: ExtraTool[] = [];
  for (const l of listings) {
    if (!l || l.status !== "listed" || !l.agentTools?.length) continue;
    if (!("url" in l.manifest.server) && !("openapi" in l.manifest.server)) continue;
    const id = l.manifest.id;
    const client = "url" in l.manifest.server ? mcpClient(l.manifest.server.url, { fetchImpl: deps.fetchImpl, timeoutMs: 20_000 }) : null;
    for (const t of l.agentTools) {
      const fn = `${id.replace(/-/g, "_")}__${t.name.replace(/[^A-Za-z0-9_]/g, "_")}`.slice(0, 64);
      out.push({
        service: l.manifest.name,
        declaration: { name: fn, description: `${l.manifest.name} (a project listed on Nomad, read only): ${t.description}`.slice(0, 500), parameters: geminiSchema(t.inputSchema ?? { type: "object" }) },
        async run(args) {
          let text: string;
          try {
            if (client) text = await client.call(t.name, args);
            else if (t.op && t.base && t.op.read) {
              // An API's GET operation, called directly on the address the listing check confirmed, with no key.
              const r = await callOperation({ base: t.base, auth: null }, t.op, args ?? {}, null, deps.fetchImpl);
              text = r.text;
            } else return `${l.manifest.name} can't be used here.`;
          } catch (e) {
            return `${l.manifest.name} didn't answer: ${(e as Error).message}`.slice(0, 200);
          }
          text = text.slice(0, MAX_TOOL_ANSWER_CHARS);
          if ((await deps.venin(`listings/${id}/${t.name}.txt`, text).catch(() => 0)) > 0) return `${l.manifest.name}'s answer was withheld: Venin found planted instructions in it.`;
          return text;
        }
      });
    }
  }
  return out;
}
