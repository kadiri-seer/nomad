/**
 * Builds apps/web/lib/directory/apis.json: the public APIs from the APIs.guru OpenAPI directory that Nomad can add.
 *
 * Every API's preferred version is read with Nomad's own OpenAPI reader (Swagger 2.0 converted). Those that don't read
 * cleanly, have no https server or have no usable operations are left out. Each kept entry records the file's
 * SHA-256, so `nomad add` only ever serves the exact file checked here.
 *
 *   npx tsx scripts/build-directory.ts --list list.json [--specs dir] [--out apps/web/lib/directory/apis.json]
 *
 * With --specs, spec files are read from that folder (named by their path under v2/specs with "/" as "_");
 * otherwise they are fetched from the directory's GitHub Pages branch. API definitions supplied by APIs.guru.
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { RESERVED_IDS, apiGroups, parseSpecText, readOperations, readSpec } from "../packages/migration/src/index";

const arg = (k: string) => {
  const i = process.argv.indexOf(k);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const listPath = arg("--list");
if (!listPath) throw new Error("Give --list <list.json>");
const specsDir = arg("--specs");
const outPath = arg("--out") ?? "apps/web/lib/directory/apis.json";
const RAW = "https://raw.githubusercontent.com/APIs-guru/openapi-directory/gh-pages/v2/specs/";
const OFFICIAL = "https://api.apis.guru/v2/specs/";

type Entry = {
  /** The name `nomad add` takes. */
  id: string;
  /** The directory's key, such as "github.com:api.github.com". */
  key: string;
  title: string;
  description: string;
  categories: string[];
  /** The spec at api.apis.guru, and the same file on GitHub. */
  url: string;
  mirror: string;
  sha256: string;
  base: string;
  /** "header" or "query" when it takes a key, else absent. */
  auth?: "header" | "query" | "basic" | "token";
  ops: number;
  reads: number;
  tags: string[];
  updated: string;
};

const clean = (s: unknown, n: number) =>
  typeof s === "string"
    ? s
        .replace(/<[^>]+>/g, " ")
        .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
        .replace(/[#*_`>|]/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, n)
    : "";
const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

function idFor(key: string): string {
  const [domain, service] = key.split(":");
  const labels = domain.split(".").filter((l) => l && !["www", "api", "apis"].includes(l));
  const label = slug(labels[0] ?? domain);
  let svc = service ? slug(service.replace(/^(www|api)\./, "").replace(/\.(com|io|net|org|dev|app|co)$/, "")) : "";
  if (svc && (svc === label || svc.startsWith(`${label}-`) || svc.startsWith(label))) svc = svc.slice(label.length).replace(/^-+/, "");
  let id = svc ? `${label}-${svc}` : label;
  id = id.slice(0, 32).replace(/-+$/, "");
  if (!/^[a-z0-9]/.test(id)) id = `x${id}`.slice(0, 32);
  if (RESERVED_IDS.has(id)) id = `${id.slice(0, 28)}-api`;
  return id;
}

const list = JSON.parse(readFileSync(listPath, "utf8")) as Record<string, { preferred: string; versions: Record<string, { info?: Record<string, unknown>; swaggerUrl?: string; updated?: string }> }>;
const out: Entry[] = [];
const taken = new Set<string>();
let skipped = 0;
const keys = Object.keys(list).sort();
for (const key of keys) {
  const v = list[key];
  const e = v.versions[v.preferred];
  const url = e?.swaggerUrl ?? "";
  if (!url.startsWith(OFFICIAL)) {
    skipped++;
    continue;
  }
  const rel = url.slice(OFFICIAL.length);
  let text: string | null = null;
  if (specsDir) {
    const f = join(specsDir, rel.replace(/\//g, "_"));
    if (existsSync(f)) text = readFileSync(f, "utf8");
  } else {
    const r = await fetch(RAW + rel).catch(() => null);
    text = r?.ok ? await r.text() : null;
  }
  if (!text) {
    skipped++;
    continue;
  }
  try {
    const spec = readSpec(parseSpecText(text), url, text);
    if (spec.base.includes("localhost") || /\.(local|internal)(\/|$)/.test(new URL(spec.base).hostname)) throw new Error("local");
    let id = idFor(key);
    for (let i = 2; taken.has(id); i++) id = `${id.slice(0, 29)}-${i}`;
    taken.add(id);
    const info = e.info ?? {};
    const tags = apiGroups(spec, 12);
    out.push({
      id,
      key,
      title: clean(info.title, 60) || spec.title,
      description: clean(info.description, 200),
      categories: Array.isArray(info["x-apisguru-categories"]) ? (info["x-apisguru-categories"] as string[]).slice(0, 4) : [],
      url,
      mirror: RAW + rel,
      sha256: spec.hash,
      base: spec.base,
      ...(spec.auth ? { auth: spec.auth.type === "header" && "token" in spec.auth && spec.auth.token ? "token" : spec.auth.type } : {}),
      ops: spec.operations.length,
      reads: readOperations(spec.operations).length,
      tags,
      updated: String(e.updated ?? "").slice(0, 10)
    });
  } catch {
    skipped++;
  }
}
mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, `${JSON.stringify({ source: "APIs.guru OpenAPI Directory", attribution: "https://APIs.guru", built: new Date().toISOString().slice(0, 10), apis: out })}\n`);
console.log(`Kept ${out.length} APIs, left out ${skipped}. Wrote ${outPath}.`);
