/**
 * Listings: a project describes its agent tools once, in a `nomad.json` it serves from its own domain at
 * `/.well-known/nomad.json`, and Nomad sets them up in every agent app it knows.
 *
 * This file holds what both sides need: the manifest's rules (the site checks a project's file with them, and
 * `nomad listing check` lets a project check its own before publishing), which tools count as reads, and the entry
 * each app gets. Every entry starts the project's server through Nomad Guard (`nomad guard run --listing`), so money
 * tools are checked against the person's limits, keys are read from Nomad's key store when the app starts the server
 * (never written into an app's settings), and the same entry works in every app, hosted servers included.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { nomadHome } from "@nomad/core/node";
import { ID_RE, isObj, readTools, type ListingManifest } from "./listing-rules";
import type { ConnectApp, Launch } from "./connect";

export * from "./listing-rules";

/** The server name a listing gets in each app's settings. */
export const listingServerName = (id: string) => id;

/**
 * The entry an app gets for a listing: Nomad Guard starting the project's server, from npm at the checked version or
 * at its hosted address. Keys aren't in it: the guard reads them from Nomad's key store when the app starts it.
 */
export function listingEntry(
  app: ConnectApp,
  m: ListingManifest,
  launch: Launch,
  platform: NodeJS.Platform = process.platform,
  /** OpenAPI listings: the checked copy of the API's description on this computer, and its GET tools that read. */
  api?: { specFile: string; read: string[] }
): Record<string, unknown> {
  const read = "openapi" in m.server ? (api?.read ?? []) : readTools(m);
  const base = [...launch.args, "guard", "run", "--server", m.id, "--vendor", m.name, "--listing", m.id, ...(read.length ? ["--read", read.join(",")] : [])];
  const keyArgs = m.key ? ["--key-env", m.key.env, ...(m.key.header ? ["--key-header", m.key.header] : []), ...(m.key.prefix !== undefined ? ["--key-prefix", m.key.prefix] : [])] : [];
  let args: string[];
  if ("url" in m.server) args = [...base, ...keyArgs, "--url", m.server.url, "--field", app === "gemini-cli" ? "httpUrl" : "url"];
  else if ("openapi" in m.server) {
    if (!api) throw new Error("An OpenAPI listing needs its checked description on this computer.");
    // The API's own tools, served by Nomad from the checked copy; the key reaches only the API.
    args = [...base, ...(m.key ? ["--key-env", "NOMAD_OPENAPI_KEY"] : []), "--", launch.command, ...launch.args, "openapi", "serve", "--spec", api.specFile, "--only", m.tools.map((t) => t.name).join(",")];
  } else {
    const npx = platform === "win32" ? ["cmd", "/c", "npx"] : ["npx"];
    args = [...base, ...keyArgs, "--", ...npx, "-y", `${m.server.package}@${m.server.version}`, ...(m.server.args ?? [])];
  }
  const env = m.env ?? {};
  return { ...(app === "claude-code" ? { type: "stdio" } : {}), command: launch.command, args, ...(Object.keys(env).length || app === "claude-code" ? { env: { ...env } } : {}) };
}

/** Whether an app's entry was written by `nomad add` (so `nomad guard off` leaves it to `nomad remove`). */
export const isListingEntry = (e: Record<string, unknown>) => Array.isArray(e.args) && (e.args as unknown[]).map(String).includes("--listing");

// ---- Keys, kept by Nomad on this computer ---------------------------------------------------------------------

export const keysDir = () => join(nomadHome(), "keys");
const keyFile = (id: string) => join(keysDir(), `${id}.key`);
const okId = (id: string) => ID_RE.test(id);

/** Saves a listing's key on this computer, readable only by you. It is never printed, sent or copied. */
export function saveKey(id: string, key: string) {
  if (!okId(id)) throw new Error("Not a listing id.");
  const v = key.trim();
  if (!v || v.length > 4096 || /[\r\n]/.test(v)) throw new Error("That doesn't look like a key.");
  mkdirSync(keysDir(), { recursive: true, mode: 0o700 });
  writeFileSync(keyFile(id), v, { mode: 0o600 });
  try {
    chmodSync(keyFile(id), 0o600);
  } catch {
    // Windows keeps it in your user folder.
  }
}
export function readKey(id: string): string | null {
  if (!okId(id) || !existsSync(keyFile(id))) return null;
  const v = readFileSync(keyFile(id), "utf8").trim();
  return v || null;
}
export const hasKey = (id: string) => readKey(id) !== null;
export function removeKey(id: string) {
  if (okId(id)) rmSync(keyFile(id), { force: true });
}

// ---- What this computer added ---------------------------------------------------------------------------------

export type AddedRecord = { id: string; name: string; version: string; checkedAt: number; apps: ConnectApp[]; skillApps: ConnectApp[]; at: string; site: string; /** Your own API, added with --openapi. */ openapi?: { source: string; only?: string[] }; /** A public API from the directory. */ directory?: { key: string; only?: string[] } };
const addedFile = () => join(nomadHome(), "added.json");
export function readAdded(): Record<string, AddedRecord> {
  try {
    const j = JSON.parse(readFileSync(addedFile(), "utf8"));
    return isObj(j) ? (j as Record<string, AddedRecord>) : {};
  } catch {
    return {};
  }
}
export function writeAdded(all: Record<string, AddedRecord>) {
  mkdirSync(nomadHome(), { recursive: true });
  writeFileSync(addedFile(), `${JSON.stringify(all, null, 2)}\n`);
}

/** A listing's version as the site checked it: its npm version, or the date its hosted server was last checked. */
export const listingVersion = (m: ListingManifest, checkedAt: number, specHash?: string) =>
  "package" in m.server ? m.server.version : "openapi" in m.server && specHash ? `spec ${specHash.slice(0, 8)}` : new Date(checkedAt).toISOString().slice(0, 10);

/** Where `nomad add` keeps the checked copy of an OpenAPI listing's description. */
export const specsDir = () => join(nomadHome(), "openapi");
