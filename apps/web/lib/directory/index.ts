/**
 * The public APIs Nomad can add by name: built from the APIs.guru OpenAPI Directory by scripts/build-directory.ts,
 * which read every API's file with Nomad's own reader and kept its SHA-256. `nomad add <id>` serves only that exact
 * file. API definitions supplied by APIs.guru (https://APIs.guru), which asks for that attribution on every page
 * that shows them.
 */
import data from "./apis.json";

export type DirectoryApi = {
  id: string;
  key: string;
  title: string;
  description: string;
  categories: string[];
  url: string;
  mirror: string;
  sha256: string;
  base: string;
  auth?: "header" | "query" | "basic" | "token";
  ops: number;
  reads: number;
  tags: string[];
  updated: string;
};

export const DIRECTORY = data as { source: string; attribution: string; built: string; apis: DirectoryApi[] };
export const ATTRIBUTION = { text: "API definitions supplied by APIs.guru", url: "https://APIs.guru", logo: "https://apis.guru/branding/logo_horizontal.svg" };
const byId = new Map(DIRECTORY.apis.map((a) => [a.id, a]));

export const directoryApi = (id: string) => byId.get(id.toLowerCase()) ?? null;

/** The domain an entry belongs to, such as "stripe.com" for "stripe.com" or "github.com:api.github.com". */
export const directoryDomain = (a: Pick<DirectoryApi, "key">) => a.key.split(":")[0].toLowerCase();

/** Simple ranked search over names, titles, descriptions, categories and parts. */
export function searchDirectory(q: string, limit = 20): DirectoryApi[] {
  const words = q.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 1).slice(0, 8);
  if (!words.length) return [];
  const scored: { a: DirectoryApi; s: number }[] = [];
  for (const a of DIRECTORY.apis) {
    const id = a.id;
    const title = a.title.toLowerCase();
    const rest = `${a.description} ${a.categories.join(" ")} ${a.tags.join(" ")} ${a.key}`.toLowerCase();
    let s = 0;
    for (const w of words) {
      if (id === w) s += 12;
      else if (id.startsWith(w)) s += 7;
      if (title.includes(w)) s += 5;
      if (rest.includes(w)) s += 2;
    }
    if (s > 0) scored.push({ a, s: s + (a.auth ? 0 : 0.5) + Math.min(1, a.reads / 50) });
  }
  return scored.sort((x, y) => y.s - x.s || x.a.id.localeCompare(y.a.id)).slice(0, limit).map((x) => x.a);
}

export const directorySummary = (a: DirectoryApi) => ({
  id: a.id,
  name: a.title,
  description: a.description,
  domain: directoryDomain(a),
  kind: "directory" as const,
  tools: a.ops,
  reads: a.reads,
  needsKey: !!a.auth,
  auth: a.auth ?? null,
  parts: a.tags,
  page: `https://www.thenomad.website/add/${a.id}`
});
