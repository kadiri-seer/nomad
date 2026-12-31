/**
 * The listing rules on their own (no file system, no app settings), so Nomad's site can check a nomad.json without
 * loading the rest of the migration engine. listing.ts re-exports all of this.
 */
import { scanText } from "@nomad/security";

/** The same names Nomad Guard always treats as risky (packages/migration/src/guard.ts): never let through as reads. */
export const RISKY = /(withdraw|transfer|send(?!_?(order|tx|transaction))|export|reveal|private_?key|seed|mnemonic|set_?(owner|admin|recipient|beneficiary)|approve_?all|unlimited_?approv|bridge)/i;

export const LISTING_VERSION = 1;
export const LISTING_PATH = "/.well-known/nomad.json";
export const MANIFEST_MAX_BYTES = 64 * 1024;
export const SKILL_MAX_BYTES = 24 * 1024;

export type ListingTool = { name: string; does: string; money?: boolean };
export type ListingServer = { url: string } | { package: string; version: string; args?: string[] } | { openapi: string };
/** For an OpenAPI listing, the key goes where the API's own description says, so env and header are left out. */
export type ListingKey = { env: string; header?: string; prefix?: string; where?: string; optional?: boolean };
export type ListingManifest = {
  nomad: 1;
  id: string;
  name: string;
  description: string;
  website: string;
  docs?: string;
  contact?: string;
  server: ListingServer;
  key?: ListingKey;
  env?: Record<string, string>;
  skill?: string;
  tools: ListingTool[];
};

/** Integrations built into Nomad and words that would mislead: no listing may take these ids. */
export const RESERVED_IDS = new Set([
  ...["autonomo", "binance", "brainchain", "bull", "coinbase", "hedgehood", "hey-research", "hey", "ibkr", "kudo", "liquid", "longbow", "memoria", "oak", "oddsengine", "ostra", "priors", "public-com", "public", "qhooks", "raeto", "robinhood", "robinhood-banking", "robinhood-trading", "rushr", "stoa", "tensorgrid", "tokyo", "tokyo-futuro", "virtuals", "zerolux", "zolva", "idlex", "venin", "upoch", "pons", "hyperliquid", "polymarket", "texel"],
  ...["nomad", "thenomad", "guard", "admin", "api", "www", "add", "new", "official", "nomad-ai", "help", "docs", "check", "list", "remove", "update", "anthropic", "claude", "openai", "codex", "cursor", "gemini"]
]);

/** Settings a project may not set: they change how programs start or load code. */
const BANNED_ENV = /^(PATH|NODE_OPTIONS|NODE_PATH|NODE_EXTRA_CA_CERTS|NODE_TLS_REJECT_UNAUTHORIZED|LD_PRELOAD|LD_LIBRARY_PATH|DYLD_.*|NPM_CONFIG_.*|npm_config_.*|PYTHONPATH|PYTHONSTARTUP|HOME|USERPROFILE|APPDATA|SHELL|COMSPEC|BASH_ENV|ENV|HTTPS?_PROXY|ALL_PROXY|NO_PROXY|SSL_CERT_FILE|GIT_.*|NOMAD_.*)$/i;
/** Names that move money even when a project says they don't: Guard always checks these. */
const MONEYISH = /(swap|buy|sell|trade|order|pay|stake|unstake|lend|borrow|repay|mint|burn|deposit|withdraw|transfer|send|bet|wager|bid|launch|open_?position|close_?position|place|execute|sign|approve|claim|bridge|redeem|fund|tip|donate|purchase|checkout|hire)/i;

export const ID_RE = /^[a-z0-9][a-z0-9-]{1,31}$/;
const NPM_NAME = /^(@[a-z0-9][a-z0-9._-]{0,63}\/)?[a-z0-9][a-z0-9._-]{0,213}$/;
const SEMVER = /^\d{1,6}\.\d{1,6}\.\d{1,6}(-[0-9A-Za-z.-]{1,40})?$/;
const ENV_NAME = /^[A-Z][A-Z0-9_]{1,47}$/;
const HEADER_NAME = /^[A-Za-z][A-Za-z0-9-]{1,63}$/;
const TOOL_NAME = /^[A-Za-z0-9_.-]{1,64}$/;

export const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown, max: number) => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max + 1) : "");

/** A domain a listing can come from: a public host name with a dot, no address, port or path. */
export function validDomain(d: unknown): string | null {
  if (typeof d !== "string") return null;
  const h = d.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/+$/, "");
  if (!/^(?=.{4,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{1,62}$/.test(h)) return null;
  if (/(^|\.)(localhost|local|internal|lan|home|corp|test|example|invalid|onion)$/.test(h)) return null;
  return h;
}

/** Whether an address is https on the listing's own domain (or one of its subdomains), with no sign-in in it. */
export function onDomain(url: unknown, domain: string): boolean {
  if (typeof url !== "string" || url.length > 500) return false;
  try {
    const u = new URL(url);
    const h = u.hostname.toLowerCase();
    return u.protocol === "https:" && !u.username && !u.password && !u.port && (h === domain || h.endsWith(`.${domain}`));
  } catch {
    return false;
  }
}

/**
 * Checks a project's nomad.json against the listing rules. `domain` is where it was served from; every address in it
 * must be on that domain. Returns the cleaned manifest, or every problem found.
 */
export function parseManifest(raw: unknown, domain: string): { manifest: ListingManifest | null; problems: string[] } {
  const p: string[] = [];
  if (!isObj(raw)) return { manifest: null, problems: ["nomad.json must be a JSON object."] };
  if (raw.nomad !== LISTING_VERSION) p.push(`"nomad" must be ${LISTING_VERSION}, the version of this format.`);
  const id = typeof raw.id === "string" ? raw.id : "";
  if (!ID_RE.test(id)) p.push(`"id" must be 2 to 32 lowercase letters, digits or dashes, such as "acme".`);
  else if (RESERVED_IDS.has(id)) p.push(`"id" "${id}" is taken by an integration built into Nomad or a reserved word. Pick another.`);
  const name = str(raw.name, 40);
  if (!name || name.length > 40) p.push(`"name" must be 1 to 40 characters.`);
  else if (/https?:|www\.|\bofficial\b|\bnomad\b/i.test(name)) p.push(`"name" can't hold an address, "official" or "Nomad".`);
  const description = str(raw.description, 200);
  if (!description || description.length > 200) p.push(`"description" must be 1 to 200 characters.`);
  if (!onDomain(raw.website, domain)) p.push(`"website" must be an https address on ${domain}.`);
  if (raw.docs !== undefined && !onDomain(raw.docs, domain) && !(typeof raw.docs === "string" && /^https:\/\/(github\.com|gitbook\.io|[a-z0-9-]+\.gitbook\.io)\//.test(raw.docs))) p.push(`"docs" must be an https address on ${domain} (or on GitHub or GitBook).`);
  const contact = raw.contact === undefined ? undefined : str(raw.contact, 80);
  if (contact !== undefined && (!contact || contact.length > 80)) p.push(`"contact" must be 1 to 80 characters.`);

  let server: ListingServer | null = null;
  if (!isObj(raw.server)) p.push(`"server" must say where the tools run: {"url": "https://..."} for a hosted server, or {"package": "...", "version": "1.2.3"} for an npm package.`);
  else if (raw.server.openapi !== undefined) {
    if (!onDomain(raw.server.openapi, domain)) p.push(`"server.openapi" must be the https address of your OpenAPI file on ${domain}.`);
    else if (raw.server.url !== undefined || raw.server.package !== undefined) p.push(`"server" takes one of "url", "package" or "openapi".`);
    else server = { openapi: String(raw.server.openapi) };
  } else if (raw.server.url !== undefined) {
    if (!onDomain(raw.server.url, domain)) p.push(`"server.url" must be an https address on ${domain}, with no sign-in in it.`);
    else if (raw.server.package !== undefined) p.push(`"server" takes a "url" or a "package", not both.`);
    else server = { url: String(raw.server.url) };
  } else {
    const pkg = typeof raw.server.package === "string" ? raw.server.package : "";
    const version = typeof raw.server.version === "string" ? raw.server.version : "";
    const args = raw.server.args;
    if (!NPM_NAME.test(pkg)) p.push(`"server.package" must be an npm package name.`);
    if (!SEMVER.test(version)) p.push(`"server.version" must be an exact version such as "1.2.3" (no ranges or tags), so everyone runs the version Nomad checked.`);
    if (args !== undefined && (!Array.isArray(args) || args.length > 10 || args.some((a) => typeof a !== "string" || !a || a.length > 100 || /[\u0000-\u001f]/.test(a)))) p.push(`"server.args" must be up to 10 short strings.`);
    if (NPM_NAME.test(pkg) && SEMVER.test(version)) server = { package: pkg, version, ...(Array.isArray(args) && args.length ? { args: args as string[] } : {}) };
  }

  let key: ListingKey | undefined;
  if (raw.key !== undefined) {
    if (!isObj(raw.key)) p.push(`"key" must be an object.`);
    else {
      const env = typeof raw.key.env === "string" ? raw.key.env : "";
      const viaSpec = !!server && "openapi" in server;
      if (viaSpec) {
        if (raw.key.env !== undefined || raw.key.header !== undefined || raw.key.prefix !== undefined) p.push(`"key" for an OpenAPI listing takes only "where" and "optional": the key goes where your OpenAPI file's securitySchemes say.`);
      } else if (!ENV_NAME.test(env) || BANNED_ENV.test(env)) p.push(`"key.env" must be the variable name the key goes in, such as "ACME_API_KEY".`);
      const header = raw.key.header === undefined ? undefined : String(raw.key.header);
      if (header !== undefined && (!HEADER_NAME.test(header) || /^(host|cookie|content-|accept|mcp-|connection|transfer-encoding)/i.test(header))) p.push(`"key.header" must be a header name such as "Authorization" or "X-Api-Key".`);
      const prefix = raw.key.prefix === undefined ? undefined : String(raw.key.prefix);
      if (prefix !== undefined && (prefix.length > 20 || /[\r\n]/.test(prefix))) p.push(`"key.prefix" must be up to 20 characters, such as "Bearer ".`);
      const where = raw.key.where === undefined ? undefined : String(raw.key.where);
      if (where !== undefined && !onDomain(where, domain)) p.push(`"key.where" must be an https address on ${domain}.`);
      if (server && "url" in server && header === undefined) p.push(`"key.header" is needed for a hosted server: the header the key goes in.`);
      key = { env: viaSpec ? "NOMAD_OPENAPI_KEY" : env, ...(header ? { header } : {}), ...(prefix !== undefined ? { prefix } : {}), ...(where ? { where } : {}), ...(raw.key.optional === true ? { optional: true } : {}) };
    }
  }

  let env: Record<string, string> | undefined;
  if (raw.env !== undefined) {
    if (!isObj(raw.env) || Object.keys(raw.env).length > 10) p.push(`"env" must be an object of up to 10 settings.`);
    else {
      env = {};
      for (const [k, v] of Object.entries(raw.env)) {
        if (!ENV_NAME.test(k) || BANNED_ENV.test(k)) p.push(`"env.${k}" isn't a setting Nomad writes.`);
        else if (key && k === key.env) p.push(`"env.${k}" is the key's variable: keys are never written in nomad.json.`);
        else if (typeof v !== "string" || v.length > 200) p.push(`"env.${k}" must be a string of up to 200 characters.`);
        else env[k] = v;
      }
      if (server && !("package" in server) && Object.keys(env).length) p.push(`"env" is for npm packages.`);
    }
  }

  const skill = raw.skill === undefined ? undefined : raw.skill;
  if (skill !== undefined && !onDomain(skill, domain)) p.push(`"skill" must be the https address of a SKILL.md on ${domain}.`);

  const tools: ListingTool[] = [];
  if (!Array.isArray(raw.tools) || !raw.tools.length || raw.tools.length > 60) p.push(`"tools" must list the server's tools, 1 to 60 of them.`);
  else {
    const seen = new Set<string>();
    for (const [i, t] of raw.tools.entries()) {
      if (!isObj(t) || typeof t.name !== "string" || !TOOL_NAME.test(t.name)) {
        p.push(`"tools[${i}].name" must be the tool's name as the server lists it.`);
        continue;
      }
      if (seen.has(t.name)) p.push(`"tools" lists ${t.name} twice.`);
      seen.add(t.name);
      const does = str(t.does, 200);
      if (!does || does.length > 200) p.push(`"tools[${i}].does" must say in up to 200 characters what ${t.name} does.`);
      if (t.money !== undefined && typeof t.money !== "boolean") p.push(`"tools[${i}].money" must be true or false.`);
      tools.push({ name: t.name, does, ...(t.money === true ? { money: true } : {}) });
    }
  }

  const known = new Set(["nomad", "id", "name", "description", "website", "docs", "contact", "server", "key", "env", "skill", "tools"]);
  for (const k of Object.keys(raw)) if (!known.has(k)) p.push(`"${k}" isn't part of nomad.json.`);
  // Each value on its own line, so a scoped package name after an address doesn't read as a sign-in.
  const text = JSON.stringify(raw, null, 1);
  if (scanText(text, "nomad.json").length) p.push("nomad.json holds what looks like a key or secret. Keys are never written in it: say which variable holds the key with \"key\".");

  if (p.length || !server) return { manifest: null, problems: p.length ? p : ["nomad.json is missing its server."] };
  return {
    manifest: { nomad: 1, id, name, description, website: String(raw.website), ...(raw.docs ? { docs: String(raw.docs) } : {}), ...(contact ? { contact } : {}), server, ...(key ? { key } : {}), ...(env && Object.keys(env).length ? { env } : {}), ...(skill ? { skill: String(skill) } : {}), tools },
    problems: []
  };
}

/**
 * The tools Nomad Guard lets through without counting: the ones the project says don't move money, whose names don't
 * sound like they do. Everything else is checked against the person's limits.
 */
export function readTools(m: Pick<ListingManifest, "tools">): string[] {
  return m.tools.filter((t) => !t.money && !MONEYISH.test(t.name) && !RISKY.test(t.name)).map((t) => t.name);
}
export const moneyTools = (m: Pick<ListingManifest, "tools">) => {
  const read = new Set(readTools(m));
  return m.tools.filter((t) => !read.has(t.name)).map((t) => t.name);
};

