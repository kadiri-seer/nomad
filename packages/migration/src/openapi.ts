/**
 * OpenAPI to agent tools: any API with an OpenAPI 3 description becomes tools an agent app can use, through the
 * small MCP server built into Nomad's command line (`nomad openapi serve`), started through Nomad Guard.
 *
 * Each operation becomes one tool, named from its operationId (or its method and path), described by its own summary,
 * taking its path, query and header parameters and its JSON body as inputs. Only GET and HEAD operations can count
 * as reads; every other operation is checked by Guard against the person's limits. Local $refs are resolved; refs to
 * other files are not followed. The API key, when there is one, reaches the API from the person's computer only.
 */
import { createHash } from "node:crypto";
import { parse as parseYaml } from "yaml";
import { RISKY } from "./listing-rules";

export const SPEC_MAX_BYTES = 16 * 1024 * 1024;
export const MAX_OPENAPI_TOOLS = 60;
export const ANSWER_MAX_CHARS = 20_000;
const METHODS = ["get", "head", "post", "put", "patch", "delete"] as const;
type Method = (typeof METHODS)[number];

export type ApiParam = { name: string; in: "path" | "query" | "header"; required: boolean; schema: unknown; description?: string };
export type ApiOperation = {
  /** The tool's name: from operationId, or the method and path. */
  name: string;
  method: Method;
  path: string;
  summary: string;
  tags: string[];
  params: ApiParam[];
  /** The JSON body's schema, when the operation takes one. */
  body?: { schema: unknown; required: boolean };
  read: boolean;
};
/**
 * Where the key goes. "basic" takes "user:password" (sent as HTTP Basic). "token" is an OAuth API used with an access
 * token you already have, sent as a bearer token: Nomad doesn't run the sign-in itself.
 */
export type ApiAuth = { type: "header"; name: string; prefix: string; token?: boolean; /** OAuth: where a refresh token gets a new access token. */ tokenUrl?: string } | { type: "query"; name: string } | { type: "basic" } | null;
export type ApiSpec = { title: string; version: string; base: string; auth: ApiAuth; operations: ApiOperation[]; hash: string };

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const clip = (s: unknown, n: number) => (typeof s === "string" ? s.replace(/\s+/g, " ").trim().slice(0, n) : "");

export const specHash = (text: string) => createHash("sha256").update(text).digest("hex");

/** Parses an OpenAPI file's text (JSON or YAML). */
export function parseSpecText(text: string): unknown {
  if (text.length > SPEC_MAX_BYTES) throw new Error(`The OpenAPI file is larger than ${SPEC_MAX_BYTES / 1024 / 1024} MB.`);
  const t = text.trim();
  if (t.startsWith("{")) return JSON.parse(t);
  return parseYaml(t, { maxAliasCount: 50 });
}

/** Resolves local `#/...` references, with a depth limit and no cycles. */
function deref(doc: Record<string, unknown>, v: unknown, depth = 0, seen: Set<string> = new Set()): unknown {
  if (depth > 12) return {};
  if (Array.isArray(v)) return v.slice(0, 200).map((x) => deref(doc, x, depth + 1, seen));
  if (!isObj(v)) return v;
  if (typeof v.$ref === "string") {
    const ref = v.$ref;
    if (!ref.startsWith("#/") || seen.has(ref)) return {};
    let cur: unknown = doc;
    for (const part of ref.slice(2).split("/").map((p) => p.replace(/~1/g, "/").replace(/~0/g, "~"))) cur = isObj(cur) ? cur[part] : undefined;
    return deref(doc, cur ?? {}, depth + 1, new Set([...seen, ref]));
  }
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v).slice(0, 200)) out[k] = deref(doc, x, depth + 1, seen);
  return out;
}

const toolName = (s: string) =>
  s
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[^A-Za-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase()
    .slice(0, 64) || "operation";

/**
 * Swagger 2.0, as OpenAPI 3: its host and basePath become the server (https only), its definitions and shared
 * parameters become components, body parameters become the JSON body, and its security definitions the schemes.
 */
export function fromSwagger2(sw: Record<string, unknown>): Record<string, unknown> {
  const moved = JSON.parse(JSON.stringify(sw).replace(/"#\/definitions\//g, '"#/components/schemas/').replace(/"#\/parameters\//g, '"#/components/parameters/').replace(/"#\/responses\//g, '"#/components/responses/')) as Record<string, unknown>;
  const schemes = Array.isArray(moved.schemes) ? moved.schemes.map(String) : [];
  const host = typeof moved.host === "string" ? moved.host : "";
  const basePath = typeof moved.basePath === "string" ? moved.basePath.replace(/\/+$/, "") : "";
  const scheme = !schemes.length || schemes.includes("https") ? "https" : String(schemes[0]);
  const asSchema = (p: Record<string, unknown>) => {
    if (isObj(p.schema)) return p.schema;
    const out: Record<string, unknown> = {};
    for (const k of ["type", "format", "enum", "items", "default", "minimum", "maximum", "pattern"]) if (p[k] !== undefined) out[k] = p[k];
    return Object.keys(out).length ? out : { type: "string" };
  };
  const convertParams = (list: unknown): { params: unknown[]; body?: { schema: unknown; required: boolean } } => {
    const params: unknown[] = [];
    let body: { schema: unknown; required: boolean } | undefined;
    for (const p of Array.isArray(list) ? list : []) {
      if (!isObj(p)) continue;
      if (typeof p.$ref === "string") params.push(p);
      else if (p.in === "body") body = { schema: isObj(p.schema) ? p.schema : { type: "object" }, required: p.required === true };
      else if (p.in === "path" || p.in === "query" || p.in === "header") params.push({ name: p.name, in: p.in, required: p.required === true, description: p.description, schema: asSchema(p) });
    }
    return { params, ...(body ? { body } : {}) };
  };
  const paths: Record<string, unknown> = {};
  for (const [path, item] of Object.entries(isObj(moved.paths) ? moved.paths : {})) {
    if (!isObj(item)) continue;
    const out: Record<string, unknown> = {};
    const shared = convertParams(item.parameters);
    if (shared.params.length) out.parameters = shared.params;
    for (const m of METHODS) {
      const op = item[m];
      if (!isObj(op)) continue;
      const { params, body } = convertParams(op.parameters);
      const b = body ?? shared.body;
      out[m] = { ...op, parameters: params, ...(b ? { requestBody: { required: b.required, content: { "application/json": { schema: b.schema } } } } : {}) };
    }
    paths[path] = out;
  }
  const securitySchemes: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(isObj(moved.securityDefinitions) ? moved.securityDefinitions : {})) {
    if (!isObj(v)) continue;
    if (v.type === "apiKey") securitySchemes[k] = v;
    else if (v.type === "basic") securitySchemes[k] = { type: "http", scheme: "basic" };
    else if (v.type === "oauth2") securitySchemes[k] = { type: "oauth2", ...(typeof v.tokenUrl === "string" ? { "x-tokenUrl": v.tokenUrl } : {}) };
  }
  const sharedParams: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(isObj(moved.parameters) ? moved.parameters : {})) if (isObj(v) && v.in !== "body") sharedParams[k] = { name: v.name, in: v.in, required: v.required === true, description: v.description, schema: asSchema(v) };
  return {
    openapi: "3.0.0",
    info: moved.info,
    servers: host ? [{ url: `${scheme}://${host}${basePath}` }] : [],
    ...(moved.security ? { security: moved.security } : {}),
    components: { schemas: isObj(moved.definitions) ? moved.definitions : {}, parameters: sharedParams, securitySchemes },
    paths
  };
}

/**
 * Reads an OpenAPI 3 document into the operations Nomad can offer. `from` is where the file came from, so a relative
 * server address resolves against it. Throws when the document isn't OpenAPI 3 or has no https server.
 */
export function readSpec(raw: unknown, from: string, text: string): ApiSpec {
  // A Swagger 2.0 file is read as the OpenAPI 3 it converts to.
  if (isObj(raw) && raw.swagger === "2.0") raw = fromSwagger2(raw);
  if (!isObj(raw) || typeof raw.openapi !== "string" || !/^3\./.test(raw.openapi)) throw new Error("That isn't an OpenAPI 3 or Swagger 2.0 document.");
  const info = isObj(raw.info) ? raw.info : {};
  const servers = Array.isArray(raw.servers) ? raw.servers : [];
  let base = "";
  for (const s of servers) {
    if (!isObj(s) || typeof s.url !== "string" || /\{/.test(s.url)) continue;
    try {
      const u = new URL(s.url, /^https?:/.test(from) ? from : undefined);
      if (u.protocol === "https:" && !u.username && !u.password) {
        base = u.toString().replace(/\/+$/, "");
        break;
      }
    } catch {
      // Not an address this can use.
    }
  }
  if (!base) throw new Error("The OpenAPI file names no https server address (servers[].url) without variables.");

  const comps = isObj(raw.components) ? raw.components : {};
  const schemes = isObj(comps.securitySchemes) ? (comps.securitySchemes as Record<string, unknown>) : {};
  const pickAuth = (sec: unknown): ApiAuth => {
    for (const req of Array.isArray(sec) ? sec : []) {
      if (!isObj(req)) continue;
      for (const name of Object.keys(req)) {
        const s = deref(raw, schemes[name]);
        if (!isObj(s)) continue;
        if (s.type === "apiKey" && typeof s.name === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(s.name)) {
          if (s.in === "header") return { type: "header", name: s.name, prefix: "" };
          if (s.in === "query") return { type: "query", name: s.name };
        }
        if (s.type === "http" && typeof s.scheme === "string" && s.scheme.toLowerCase() === "bearer") return { type: "header", name: "Authorization", prefix: "Bearer " };
        if (s.type === "http" && typeof s.scheme === "string" && s.scheme.toLowerCase() === "basic") return { type: "basic" };
        if (s.type === "oauth2" || s.type === "openIdConnect") {
          const flows = isObj(s.flows) ? Object.values(s.flows) : [];
          const found = [s["x-tokenUrl"], ...flows.map((f) => (isObj(f) ? f.tokenUrl : undefined))].find((u): u is string => typeof u === "string" && /^https:\/\/[^\s]+$/.test(u));
          return { type: "header", name: "Authorization", prefix: "Bearer ", token: true, ...(found ? { tokenUrl: found } : {}) };
        }
      }
    }
    return null;
  };
  let auth = pickAuth(raw.security);
  if (!auth) for (const s of Object.keys(schemes)) if ((auth = pickAuth([{ [s]: [] }]))) break;

  const ops: ApiOperation[] = [];
  const names = new Set<string>();
  const paths = isObj(raw.paths) ? raw.paths : {};
  for (const [path, itemRaw] of Object.entries(paths)) {
    if (!path.startsWith("/") || ops.length >= 1000) continue;
    const item = deref(raw, itemRaw);
    if (!isObj(item)) continue;
    const shared = Array.isArray(item.parameters) ? item.parameters : [];
    for (const method of METHODS) {
      const op = item[method];
      if (!isObj(op) || op.deprecated === true) continue;
      const params: ApiParam[] = [];
      for (const pr of [...shared, ...(Array.isArray(op.parameters) ? op.parameters : [])].map((x) => deref(raw, x))) {
        if (!isObj(pr) || typeof pr.name !== "string" || !["path", "query", "header"].includes(String(pr.in))) continue;
        if (pr.in === "header" && /^(authorization|cookie|host|content-|accept)/i.test(pr.name)) continue;
        if (auth?.type === "query" && pr.in === "query" && pr.name === auth.name) continue;
        const existing = params.findIndex((x) => x.name === pr.name && x.in === pr.in);
        const p: ApiParam = { name: pr.name, in: pr.in as ApiParam["in"], required: pr.in === "path" || pr.required === true, schema: isObj(pr.schema) ? pr.schema : { type: "string" }, ...(clip(pr.description, 200) ? { description: clip(pr.description, 200) } : {}) };
        if (existing >= 0) params[existing] = p;
        else params.push(p);
      }
      let body: ApiOperation["body"];
      const rb = deref(raw, op.requestBody);
      if (isObj(rb) && isObj(rb.content)) {
        const json = Object.entries(rb.content).find(([k]) => /json/i.test(k));
        if (json && isObj(json[1])) body = { schema: (json[1] as Record<string, unknown>).schema ?? { type: "object" }, required: rb.required === true };
      }
      let name = toolName(typeof op.operationId === "string" ? op.operationId : `${method}_${path}`);
      for (let i = 2; names.has(name); i++) name = `${name.slice(0, 60)}_${i}`;
      names.add(name);
      ops.push({
        name,
        method,
        path,
        summary: clip(op.summary, 200) || clip(op.description, 200) || `${method.toUpperCase()} ${path}`,
        tags: Array.isArray(op.tags) ? op.tags.filter((t): t is string => typeof t === "string").slice(0, 5) : [],
        params,
        ...(body ? { body } : {}),
        read: method === "get" || method === "head"
      });
    }
  }
  if (!ops.length) throw new Error("The OpenAPI file has no operations Nomad can use.");
  return { title: clip(info.title, 60) || "API", version: clip(info.version, 30), base, auth, operations: ops, hash: specHash(text) };
}

/** An operation's group: the first part of its path that isn't a version or a parameter, such as "charges". */
export const opGroup = (op: Pick<ApiOperation, "path">) => op.path.split("/").find((seg) => seg && !/^v\d+(\.\d+)?$/i.test(seg) && !seg.startsWith("{"))?.toLowerCase() ?? "";

/** What a big API can be narrowed to: its tags, or else its path groups, most used first. */
export function apiGroups(spec: Pick<ApiSpec, "operations">, max = 20): string[] {
  const count = new Map<string, number>();
  const tagged = spec.operations.some((o) => o.tags.length);
  for (const o of spec.operations) for (const g of tagged ? o.tags : [opGroup(o)]) if (g) count.set(g, (count.get(g) ?? 0) + 1);
  return [...count.entries()].sort((a, b) => b[1] - a[1]).slice(0, max).map(([g]) => g);
}

/** The operations to offer: the names, tags or path groups asked for, or all of them when there are few enough. */
export function chooseOperations(spec: ApiSpec, only?: string[]): ApiOperation[] {
  if (only?.length) {
    const want = new Set(only.map((s) => s.toLowerCase()));
    const out = spec.operations.filter((o) => want.has(o.name) || o.tags.some((t) => want.has(t.toLowerCase())) || want.has(opGroup(o)));
    if (!out.length) throw new Error(`None of ${only.join(", ")} is an operation or tag in this API.`);
    if (out.length > MAX_OPENAPI_TOOLS) throw new Error(`That picks ${out.length} operations; agents work best with at most ${MAX_OPENAPI_TOOLS}. Pick fewer.`);
    return out;
  }
  if (spec.operations.length > MAX_OPENAPI_TOOLS) {
    const groups = apiGroups(spec, 30);
    throw new Error(`This API has ${spec.operations.length} operations; agents work best with at most ${MAX_OPENAPI_TOOLS}. Choose some with --only${groups.length ? `, such as --only ${groups.slice(0, 2).join(",")} (its parts: ${groups.join(", ")})` : ""}.`);
  }
  return spec.operations;
}

/** An operation's inputs as one JSON Schema object, for the tool's inputSchema. */
export function inputSchema(op: ApiOperation): Record<string, unknown> {
  const props: Record<string, unknown> = {};
  const required: string[] = [];
  for (const p of op.params) {
    props[p.name] = { ...(isObj(p.schema) ? p.schema : { type: "string" }), ...(p.description ? { description: p.description } : {}) };
    if (p.required) required.push(p.name);
  }
  if (op.body) {
    props.body = isObj(op.body.schema) ? op.body.schema : { type: "object" };
    if (op.body.required) required.push("body");
  }
  return { type: "object", properties: props, ...(required.length ? { required } : {}) };
}

/** The MCP tool for an operation. */
export const operationTool = (op: ApiOperation) => ({
  name: op.name,
  description: `${op.summary} (${op.method.toUpperCase()} ${op.path})`.slice(0, 500),
  inputSchema: inputSchema(op),
  annotations: { readOnlyHint: op.read, destructiveHint: op.method === "delete" }
});

/** Calls an operation on the API, with the key when there is one, and answers its reply as text. */
export async function callOperation(spec: Pick<ApiSpec, "base" | "auth">, op: ApiOperation, args: Record<string, unknown>, key: string | null, fetchImpl: typeof fetch = fetch): Promise<{ ok: boolean; text: string; status?: number }> {
  let path = op.path;
  const query = new URLSearchParams();
  const headers: Record<string, string> = { accept: "application/json, text/plain;q=0.9, */*;q=0.5", "user-agent": "nomad-openapi/1" };
  for (const p of op.params) {
    const v = args[p.name];
    if (v === undefined || v === null || v === "") {
      if (p.required) return { ok: false, text: `${p.name} is needed.` };
      continue;
    }
    const s = typeof v === "object" ? JSON.stringify(v) : String(v);
    if (p.in === "path") path = path.replace(`{${p.name}}`, encodeURIComponent(s));
    else if (p.in === "query") {
      if (Array.isArray(v)) for (const x of v) query.append(p.name, String(x));
      else query.set(p.name, s);
    } else if (/^[A-Za-z0-9-]{1,64}$/.test(p.name) && !/[\r\n]/.test(s)) headers[p.name] = s.slice(0, 500);
  }
  if (/\{[^}]+\}/.test(path)) return { ok: false, text: `Missing ${path.match(/\{([^}]+)\}/)![1]}.` };
  if (key && spec.auth?.type === "header") headers[spec.auth.name] = `${spec.auth.prefix}${key}`;
  if (key && spec.auth?.type === "basic") headers.Authorization = `Basic ${Buffer.from(key).toString("base64")}`;
  if (key && spec.auth?.type === "query") query.set(spec.auth.name, key);
  let body: string | undefined;
  if (op.body && args.body !== undefined) {
    body = JSON.stringify(args.body);
    headers["content-type"] = "application/json";
  } else if (op.body?.required) return { ok: false, text: "body is needed." };
  const url = `${spec.base}${path}${query.size ? `?${query}` : ""}`;
  // Every call stays on the API's own address.
  if (!url.startsWith(`${spec.base}/`) && url !== spec.base) return { ok: false, text: "That call would leave the API's address." };
  let r: Response;
  try {
    r = await fetchImpl(url, { method: op.method.toUpperCase(), headers, body, redirect: "error", signal: AbortSignal.timeout(30_000) });
  } catch (e) {
    return { ok: false, text: `The API didn't answer (${(e as Error).message}).` };
  }
  let text = op.method === "head" ? "" : await r.text().catch(() => "");
  if (key) text = text.split(key).join("[key]");
  if (text.length > ANSWER_MAX_CHARS) text = `${text.slice(0, ANSWER_MAX_CHARS)}\n[cut at ${ANSWER_MAX_CHARS.toLocaleString("en-US")} characters]`;
  return { ok: r.ok, status: r.status, text: r.ok ? text || `${r.status} ${r.statusText}`.trim() : `The API answered ${r.status}${text ? `: ${text.slice(0, 2000)}` : ""}` };
}

/**
 * The operations Nomad Guard lets through as reads: GET and HEAD only, never one named like a transfer or a key, and
 * never one the project marked as moving money. Everything else is checked against the person's limits.
 */
export function readOperations(ops: ApiOperation[], declared?: { name: string; money?: boolean }[]): string[] {
  const money = new Set((declared ?? []).filter((t) => t.money).map((t) => t.name));
  return ops.filter((o) => o.read && !RISKY.test(o.name) && !money.has(o.name)).map((o) => o.name);
}
