/**
 * Listings on the site: a project lists its agent tools by serving a nomad.json from its own domain
 * (/.well-known/nomad.json) and asking Nomad to check it. Serving the file is what shows the project controls that
 * domain; every address in it must be on that domain.
 *
 * The check runs the listing rules (packages/migration/src/listing.ts), looks for keys and secrets, runs Venin over
 * every description and the skill, confirms the npm package exists at the exact version named, or that the hosted
 * server answers as an MCP server with the tools the file lists. A listing that passes is kept, and checked again
 * every day; one that stops passing is marked and can't be added until it passes again. Nomad doesn't review
 * listings by hand: each page says it was listed by the project and checked automatically.
 */
import { createHash } from "node:crypto";
import { onDomain, parseManifest, readTools, moneyTools, validDomain, LISTING_PATH, MANIFEST_MAX_BYTES, SKILL_MAX_BYTES, type ListingManifest } from "@nomad/migration/listing-rules";
import { inputSchema, parseSpecText, readOperations, readSpec, MAX_OPENAPI_TOOLS, SPEC_MAX_BYTES, type ApiOperation } from "@nomad/migration/openapi";

/** For hosted agents, operations named like payments or orders stay out even when they are GETs. */
const MONEYISH_NAME = /(swap|buy|sell|trade|order|pay|stake|lend|borrow|mint|burn|deposit|withdraw|transfer|send|bet|bid|launch|execute|sign|approve|claim|bridge|redeem|fund|purchase|checkout)/i;
import { scanText } from "@nomad/security";
import type { RedisLike } from "../redis";
import { mcpClient, type McpTool } from "./mcp";
import { directoryApi, directoryDomain } from "../directory";

type FetchLike = typeof fetch;
type Venin = (path: string, text: string) => Promise<number>;

export type Listing = {
  manifest: ListingManifest;
  domain: string;
  addedAt: number;
  checkedAt: number;
  status: "listed" | "failing";
  problem?: string;
  checks: {
    kind: "hosted" | "npm" | "openapi";
    /** Hosted: whether its server answered without a key, or asked for one. */
    server?: "answers" | "needs-key";
    /** Hosted, answered: the tools the server lists, and any it lists that nomad.json doesn't. */
    found?: string[];
    undeclared?: string[];
    npm?: { integrity: string | null };
    /** OpenAPI: the checked file's hash (nomad add refuses a copy that differs), its server, and its reads. */
    openapi?: { hash: string; base: string; title: string; operations: number; read: string[] };
    skill?: { bytes: number; sha256: string };
  };
  /** The checked copy of its skill, which `nomad add` writes. */
  skillText?: string;
  /** Hosted and keyless: its read-only tools as its server describes them, for Nomad's hosted agents. */
  agentTools?: { name: string; description: string; inputSchema?: unknown; op?: ApiOperation; base?: string }[];
};

const KEY = (id: string) => `nomad:listing:${id}`;
const DOMAIN = (d: string) => `nomad:listing:domain:${d}`;
const ALL = "nomad:listings";
export const RECHECK_MS = 86_400_000;

export class ListingError extends Error {
  constructor(public problems: string[], public status = 400) {
    super(problems[0] ?? "This listing didn't pass.");
  }
}

/** Ids and domains Nomad's team has taken off (NOMAD_LISTING_BLOCK, comma separated). */
const blocked = () => new Set((process.env.NOMAD_LISTING_BLOCK ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean));
export const isBlocked = (l: { manifest: { id: string }; domain: string }) => blocked().has(l.manifest.id) || blocked().has(l.domain);

async function fetchText(fetchImpl: FetchLike, url: string, max: number): Promise<{ status: number; text: string }> {
  const r = await fetchImpl(url, { redirect: "error", cache: "no-store", signal: AbortSignal.timeout(10_000), headers: { accept: "application/json, text/plain, */*", "user-agent": "nomad-listing-check/1" } });
  const len = Number(r.headers.get("content-length") ?? 0);
  if (len > max) throw new ListingError([`${url} is larger than ${Math.round(max / 1024)} KB.`]);
  const text = await r.text();
  if (text.length > max) throw new ListingError([`${url} is larger than ${Math.round(max / 1024)} KB.`]);
  return { status: r.status, text };
}

/** The whole check, from the project's domain. Throws a ListingError with every problem found. */
export async function checkListing(domainIn: string, deps: { fetchImpl?: FetchLike; venin: Venin; now?: number }): Promise<Omit<Listing, "addedAt">> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const now = deps.now ?? Date.now();
  const domain = validDomain(domainIn);
  if (!domain) throw new ListingError(["Give the project's domain, such as acme.xyz."]);
  if (blocked().has(domain)) throw new ListingError(["This domain can't be listed on Nomad."], 403);
  const at = `https://${domain}${LISTING_PATH}`;
  let file;
  try {
    file = await fetchText(fetchImpl, at, MANIFEST_MAX_BYTES);
  } catch (e) {
    if (e instanceof ListingError) throw e;
    throw new ListingError([`Nomad couldn't fetch ${at} (${(e as Error).message}). Serve nomad.json there, with no redirect.`]);
  }
  if (file.status !== 200) throw new ListingError([`${at} answered ${file.status}. Serve nomad.json there, with no redirect.`]);
  let raw: unknown;
  try {
    raw = JSON.parse(file.text);
  } catch {
    throw new ListingError([`${at} isn't JSON.`]);
  }
  const { manifest: m, problems } = parseManifest(raw, domain);
  if (!m) throw new ListingError(problems);
  if (blocked().has(m.id)) throw new ListingError(["This listing can't be on Nomad."], 403);

  const p: string[] = [];
  const say = [m.name, m.description, ...m.tools.map((t) => `${t.name}: ${t.does}`)].join("\n");
  if ((await deps.venin(`listings/${m.id}/nomad.json`, say).catch(() => 0)) > 0) p.push("Venin found what look like planted instructions in nomad.json's descriptions.");

  const checks: Listing["checks"] = { kind: "url" in m.server ? "hosted" : "openapi" in m.server ? "openapi" : "npm" };
  let skillText: string | undefined;
  if (m.skill) {
    try {
      const s = await fetchText(fetchImpl, m.skill, SKILL_MAX_BYTES);
      if (s.status !== 200 || !s.text.trim()) p.push(`The skill at ${m.skill} answered ${s.status}.`);
      else if (scanText(s.text, "SKILL.md").length) p.push("The skill holds what looks like a key or secret.");
      else if ((await deps.venin(`listings/${m.id}/SKILL.md`, s.text).catch(() => 0)) > 0) p.push("Venin found what look like planted instructions in the skill.");
      else {
        skillText = s.text;
        checks.skill = { bytes: Buffer.byteLength(s.text), sha256: createHash("sha256").update(s.text).digest("hex") };
      }
    } catch (e) {
      p.push(e instanceof ListingError ? e.message : `Nomad couldn't fetch the skill at ${m.skill}.`);
    }
  }

  let agentTools: Listing["agentTools"];
  if ("package" in m.server) {
    const name = m.server.package.startsWith("@") ? m.server.package.replace("/", "%2f") : m.server.package;
    try {
      const r = await fetchImpl(`https://registry.npmjs.org/${name}/${encodeURIComponent(m.server.version)}`, { cache: "no-store", signal: AbortSignal.timeout(10_000) });
      if (r.status !== 200) p.push(`npm has no ${m.server.package}@${m.server.version}.`);
      else {
        const j = (await r.json().catch(() => ({}))) as { dist?: { integrity?: string }; deprecated?: string };
        if (j.deprecated) p.push(`${m.server.package}@${m.server.version} is deprecated on npm.`);
        checks.npm = { integrity: typeof j.dist?.integrity === "string" ? j.dist.integrity : null };
      }
    } catch {
      p.push("Nomad couldn't reach npm to check the package. Try again in a minute.");
    }
  } else if ("openapi" in m.server) {
    // An API with an OpenAPI description: Nomad offers its operations as tools, from the copy it checked here.
    try {
      const f = await fetchText(fetchImpl, m.server.openapi, SPEC_MAX_BYTES);
      if (f.status !== 200) p.push(`The OpenAPI file at ${m.server.openapi} answered ${f.status}.`);
      else {
        const spec = readSpec(parseSpecText(f.text), m.server.openapi, f.text);
        if (!onDomain(spec.base, domain)) p.push(`The API's server address (${spec.base}) must be https on ${domain}.`);
        const names = new Set(spec.operations.map((o) => o.name));
        const missing = m.tools.filter((t) => !names.has(t.name)).map((t) => t.name);
        if (missing.length) p.push(`nomad.json lists tools its OpenAPI file doesn't have: ${missing.slice(0, 8).join(", ")}. See them with npx thenomad openapi tools ${m.server.openapi}`);
        if (m.tools.length > MAX_OPENAPI_TOOLS) p.push(`An OpenAPI listing offers at most ${MAX_OPENAPI_TOOLS} operations.`);
        if (m.key && !spec.auth) p.push(`nomad.json says the API takes a key, but its OpenAPI file has no API key or bearer securityScheme.`);
        const chosen = spec.operations.filter((o) => m.tools.some((t) => t.name === o.name));
        const read = readOperations(chosen, m.tools);
        checks.openapi = { hash: spec.hash, base: spec.base, title: spec.title, operations: spec.operations.length, read };
        if (!m.key || m.key.optional) {
          const readSet = new Set(read.filter((n) => !MONEYISH_NAME.test(n)));
          agentTools = chosen
            .filter((o) => readSet.has(o.name))
            .slice(0, 12)
            .map((o) => ({ name: o.name, description: `${m.tools.find((t) => t.name === o.name)?.does ?? o.summary}`.slice(0, 400), inputSchema: inputSchema(o), op: o, base: spec.base }));
        }
      }
    } catch (e) {
      p.push(e instanceof ListingError ? e.message : `Nomad couldn't read the OpenAPI file at ${m.server.openapi}: ${(e as Error).message}`);
    }
  } else {
    let tools: McpTool[] | null = null;
    try {
      tools = await mcpClient(m.server.url, { fetchImpl, timeoutMs: 12_000 }).listTools();
      checks.server = "answers";
    } catch (e) {
      const msg = (e as Error).message;
      if (/HTTP 40[13]/.test(msg) && m.key) checks.server = "needs-key";
      else p.push(`The server at ${m.server.url} didn't answer as an MCP server (${msg.slice(0, 80)}).`);
    }
    if (tools) {
      const found = tools.map((t) => t.name).slice(0, 200);
      const declared = new Set(m.tools.map((t) => t.name));
      const missing = m.tools.filter((t) => !found.includes(t.name)).map((t) => t.name);
      if (missing.length) p.push(`nomad.json lists tools its server doesn't have: ${missing.slice(0, 8).join(", ")}.`);
      checks.found = found;
      checks.undeclared = found.filter((n) => !declared.has(n));
      // Hosted agents may use only tools that read: declared as not moving money, named like a read, and marked
      // read-only by the server itself. Never one that needs a key.
      if (!m.key || m.key.optional) {
        const read = new Set(readTools(m));
        agentTools = tools
          .filter((t) => read.has(t.name) && t.annotations?.readOnlyHint === true && !t.annotations?.destructiveHint)
          .slice(0, 12)
          .map((t) => ({ name: t.name, description: String(t.description ?? m.tools.find((x) => x.name === t.name)?.does ?? "").slice(0, 400), ...(t.inputSchema ? { inputSchema: t.inputSchema } : {}) }));
      }
    }
  }
  if (p.length) throw new ListingError(p);
  return { manifest: m, domain, checkedAt: now, status: "listed", checks, ...(skillText ? { skillText } : {}), ...(agentTools?.length ? { agentTools } : {}) };
}

export function listingStore(redis: RedisLike) {
  const get = async (id: string): Promise<Listing | null> => {
    if (!/^[a-z0-9][a-z0-9-]{1,31}$/.test(id)) return null;
    const raw = (await redis.cmd(["GET", KEY(id)])) as string | null;
    if (!raw) return null;
    try {
      return JSON.parse(raw) as Listing;
    } catch {
      return null;
    }
  };
  return {
    get,
    async byDomain(domain: string) {
      const d = validDomain(domain);
      const id = d ? ((await redis.cmd(["GET", DOMAIN(d)])) as string | null) : null;
      return id ? get(id) : null;
    },
    /** Saves a checked listing. An id belongs to the domain that first listed it, and a domain keeps its one id. */
    async save(l: Omit<Listing, "addedAt">, now = Date.now()): Promise<Listing> {
      // A name from the public directory belongs to that API's own domain: only it can list under that name.
      const dir = directoryApi(l.manifest.id);
      if (dir && l.domain !== directoryDomain(dir) && !l.domain.endsWith(`.${directoryDomain(dir)}`)) throw new ListingError([`"${l.manifest.id}" is the name of ${dir.title} in the public API directory. Pick another id.`], 409);
      const prev = await get(l.manifest.id);
      if (prev && prev.domain !== l.domain) throw new ListingError([`"${l.manifest.id}" is listed by another domain. Pick another id.`], 409);
      const mine = (await redis.cmd(["GET", DOMAIN(l.domain)])) as string | null;
      if (mine && mine !== l.manifest.id) throw new ListingError([`${l.domain} is listed as "${mine}". Keep that id in nomad.json.`], 409);
      const full: Listing = { ...l, addedAt: prev?.addedAt ?? now };
      await redis.cmd(["SET", KEY(full.manifest.id), JSON.stringify(full)]);
      await redis.cmd(["SET", DOMAIN(full.domain), full.manifest.id]);
      await redis.cmd(["SADD", ALL, full.manifest.id]);
      return full;
    },
    async markFailing(id: string, problem: string, now = Date.now()) {
      const l = await get(id);
      if (!l) return;
      await redis.cmd(["SET", KEY(id), JSON.stringify({ ...l, status: "failing", problem: problem.slice(0, 300), checkedAt: now } satisfies Listing)]);
    },
    async all(): Promise<Listing[]> {
      const ids = ((await redis.cmd(["SMEMBERS", ALL])) as string[] | null) ?? [];
      const out = (await Promise.all(ids.slice(0, 500).map(get))).filter((l): l is Listing => !!l && !isBlocked(l));
      return out.sort((a, b) => a.manifest.name.localeCompare(b.manifest.name));
    }
  };
}

/** What the listings page and API show for one listing. */
export function listingSummary(l: Listing) {
  const m = l.manifest;
  return {
    id: m.id,
    name: m.name,
    description: m.description,
    domain: l.domain,
    website: m.website,
    kind: l.checks.kind,
    tools: m.tools.length,
    money: l.checks.openapi ? m.tools.length - l.checks.openapi.read.length : moneyTools(m).length,
    needsKey: !!m.key && !m.key.optional,
    agents: (l.agentTools?.length ?? 0) > 0,
    status: l.status,
    checkedAt: l.checkedAt,
    page: `https://www.thenomad.website/add/${m.id}`
  };
}

/** Checks again, every day, the listings checked longest ago (a few per run). Never throws. */
export async function recheckListings(redis: RedisLike, deps: { fetchImpl?: FetchLike; venin: Venin; now?: number; limit?: number }) {
  const now = deps.now ?? Date.now();
  const store = listingStore(redis);
  const due = (await store.all()).filter((l) => now - l.checkedAt > RECHECK_MS).sort((a, b) => a.checkedAt - b.checkedAt).slice(0, deps.limit ?? 3);
  let done = 0;
  for (const l of due) {
    try {
      const fresh = await checkListing(l.domain, { ...deps, now });
      if (fresh.manifest.id !== l.manifest.id) await store.markFailing(l.manifest.id, `${l.domain} now lists "${fresh.manifest.id}" instead.`, now);
      else await store.save(fresh, now);
    } catch (e) {
      await store.markFailing(l.manifest.id, e instanceof ListingError ? e.problems.join(" ") : (e as Error).message, now).catch(() => undefined);
    }
    done++;
  }
  return done;
}
