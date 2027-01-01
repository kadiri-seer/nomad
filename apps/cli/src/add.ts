/**
 * `nomad add <project>`: a listed project's agent tools, set up in every agent app on this computer.
 * `nomad remove <project>` takes them out again, and `nomad listing check` lets a project check its nomad.json.
 *
 * Nomad's site keeps the listing and checks it (apps/web/lib/server/listings.ts); this reads the checked copy, shows
 * what it will write, and writes each app's entry with a backup. Every entry starts the project's server through
 * Nomad Guard. A key, when the project needs one, is asked for here, kept in Nomad's key store on this computer, and
 * read by the guard when an app starts the server. It is never printed, sent, or written into an app's settings.
 */
import { createInterface } from "node:readline";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { Option, type Command } from "commander";
import { NomadError } from "@nomad/core";
import { displayPath } from "@nomad/core/node";
import {
  connectTargets,
  guardDir,
  hasKey,
  isListingEntry,
  listingEntry,
  listingVersion,
  moneyTools,
  nomadLaunch,
  parseManifest,
  readAdded,
  readTools,
  removeKey,
  saveKey,
  saveCredential,
  type TokenCredential,
  serversAt,
  validDomain,
  writeAdded,
  writeServer,
  chooseOperations,
  parseSpecText,
  readOperations,
  readSpec,
  specHash,
  specsDir,
  ID_RE,
  SPEC_MAX_BYTES,
  MAX_OPENAPI_TOOLS,
  type ApiOperation,
  type ApiAuth,
  type AddedRecord,
  type ConnectApp,
  type ConnectTarget,
  type GuardTarget,
  type ListingManifest
} from "@nomad/migration";
import { CMD, bold, dim, green, print, red, yellow } from "./format";
import type { CliKit } from "./home";

export const DEFAULT_SITE = "https://www.thenomad.website";
const list = (v?: string) => (v ? v.split(",").map((s) => s.trim()).filter(Boolean) : undefined);

export type SiteListing = {
  manifest: ListingManifest;
  domain: string;
  checkedAt: number;
  status: "listed" | "failing";
  problem?: string;
  skillText?: string;
  checks: { kind: "hosted" | "npm" | "openapi"; openapi?: { hash: string; base: string; read: string[] } };
};

const siteOf = (o: { site?: string }) => (typeof o.site === "string" && /^https?:\/\/[^\s/]+$/.test(o.site) ? o.site : process.env.NOMAD_SITE?.trim() || DEFAULT_SITE);

/** A public API from the APIs.guru directory, as Nomad's site describes it (the exact file, by its SHA-256). */
export type DirectoryEntry = { id: string; key: string; title: string; description: string; url: string; mirror: string; sha256: string; base: string; auth?: string; ops: number; reads: number; tags: string[] };
export type DirectoryHit = { directory: DirectoryEntry };
export const isDirectory = (x: SiteListing | DirectoryHit): x is DirectoryHit => "directory" in x;

export async function fetchListing(site: string, id: string, fetchImpl: typeof fetch = fetch): Promise<SiteListing | DirectoryHit> {
  const q = id.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{1,31}$/.test(q) && !validDomain(q)) throw new NomadError(`"${id}" isn't a listing id or a domain.`, "usage", `See what is listed at ${DEFAULT_SITE}/add`);
  let r: Response;
  try {
    r = await fetchImpl(`${site}/api/listings/${encodeURIComponent(q)}`, { signal: AbortSignal.timeout(20_000) });
  } catch (e) {
    throw new NomadError(`Nomad's site didn't answer (${(e as Error).message}).`, "network");
  }
  const j = (await r.json().catch(() => ({}))) as SiteListing & { error?: string };
  if (r.status === 404) throw new NomadError(j.error ?? `Nothing is listed as "${q}".`, "not-found", `See what is listed at ${DEFAULT_SITE}/add`);
  if (!r.ok) throw new NomadError(j.error ?? `Nomad's site answered ${r.status}.`, "network");
  const hit = (j as unknown as Partial<DirectoryHit>).directory;
  if (hit && typeof hit.sha256 === "string" && /^https:\/\//.test(hit.url)) return { directory: hit };
  // The site checked it, and the rules are checked here too, against the domain it was listed from.
  const again = parseManifest(j.manifest, j.domain);
  if (!again.manifest) throw new NomadError(`The listing for "${q}" didn't pass Nomad's rules here: ${again.problems[0]}`, "validation");
  return { ...j, manifest: again.manifest };
}

const asGuardTarget = (t: ConnectTarget): GuardTarget => ({ app: t.app, displayName: t.displayName, scope: "user", config: t.config, format: t.format, keyPath: t.keyPath.slice(0, -1) });

type Step = { target: ConnectTarget; state: "add" | "update" | "same" | "skip"; why?: string; entry: Record<string, unknown> };

/** What adding a listing would write, app by app. */
export function addPlan(m: ListingManifest, launch: { command: string; args: string[] }, apps?: string[], api?: { specFile: string; read: string[] }): Step[] {
  const targets = connectTargets().filter((t) => (apps?.length ? apps.includes(t.app) : t.detected));
  return targets.map((target) => {
    const entry = listingEntry(target.app, m, launch, process.platform, api);
    let servers: Record<string, Record<string, unknown>> | null = null;
    try {
      servers = serversAt(asGuardTarget(target));
    } catch (e) {
      return { target, state: "skip", why: (e as Error).message, entry };
    }
    const prev = servers?.[m.id];
    if (!prev) return { target, state: "add", entry };
    if (!isListingEntry(prev)) return { target, state: "skip", why: `it already has a server named ${m.id} that Nomad didn't add`, entry };
    return { target, state: JSON.stringify(prev) === JSON.stringify(entry) ? "same" : "update", entry };
  });
}

// ---- OpenAPI --------------------------------------------------------------------------------------------------

export type PreparedApi = { specFile: string; read: string[]; hash: string; base: string; title: string; auth: boolean; authInfo?: ApiAuth; ops: ApiOperation[] };

/** An OpenAPI file's text, from an https address (no redirects) or a file on this computer. */
export async function readSpecSource(src: string, fetchImpl: typeof fetch = fetch): Promise<{ text: string; from: string }> {
  if (/^https:\/\//.test(src)) {
    let r: Response;
    try {
      r = await fetchImpl(src, { redirect: "error", signal: AbortSignal.timeout(30_000), headers: { accept: "application/json, application/yaml, text/yaml, */*" } });
    } catch (e) {
      throw new NomadError(`Couldn't fetch ${src} (${(e as Error).message}).`, "network");
    }
    if (!r.ok) throw new NomadError(`${src} answered ${r.status}.`, "network");
    const text = await r.text();
    if (text.length > SPEC_MAX_BYTES) throw new NomadError("That OpenAPI file is larger than 2 MB.", "validation");
    return { text, from: src };
  }
  if (/^http:\/\//.test(src)) throw new NomadError("Use the https address of the OpenAPI file.", "usage");
  const path = resolve(src);
  if (!existsSync(path)) throw new NomadError(`No file at ${src}.`, "not-found");
  return { text: readFileSync(path, "utf8"), from: `file://${path}` };
}

/** Keeps the checked copy here, so every app serves the same description Nomad (or you) looked at. */
function keepSpec(id: string, text: string): string {
  mkdirSync(specsDir(), { recursive: true });
  const file = join(specsDir(), `${id}.openapi`);
  writeFileSync(file, text);
  return file;
}

/** A listed API: its description must be exactly the one Nomad's site checked. */
export async function listedApi(l: SiteListing, fetchImpl: typeof fetch = fetch): Promise<PreparedApi> {
  const m = l.manifest;
  if (!("openapi" in m.server) || !l.checks.openapi) throw new NomadError("This listing has no checked OpenAPI file.", "validation");
  const { text, from } = await readSpecSource(m.server.openapi, fetchImpl);
  if (specHash(text) !== l.checks.openapi.hash) throw new NomadError(`${m.name}'s OpenAPI file changed after Nomad last checked it, so it wasn't added. Nomad checks it again within a day; try then.`, "validation");
  const spec = readSpec(parseSpecText(text), from, text);
  const ops = spec.operations.filter((op) => m.tools.some((t) => t.name === op.name));
  return { specFile: keepSpec(m.id, text), read: readOperations(ops, m.tools), hash: spec.hash, base: spec.base, title: spec.title, auth: !!spec.auth, authInfo: spec.auth, ops };
}

/** A public API from the directory: only the exact file Nomad checked, narrowed with --only when it is big. */
export async function directoryApi(e: DirectoryEntry, o: { only?: string[] }, fetchImpl: typeof fetch = fetch): Promise<{ manifest: ListingManifest; api: PreparedApi }> {
  let got: { text: string; from: string } | null = null;
  for (const u of [e.url, e.mirror]) {
    try {
      got = await readSpecSource(u, fetchImpl);
      if (specHash(got.text) === e.sha256) break;
      got = null;
    } catch {
      got = null;
    }
  }
  if (!got) throw new NomadError(`${e.title}'s OpenAPI file couldn't be fetched as Nomad checked it (it may have changed since). Try again later, or add the current file for yourself with ${CMD} add --openapi ${e.url} --id ${e.id}.`, "validation");
  const spec = readSpec(parseSpecText(got.text), e.url, got.text);
  let ops;
  try {
    ops = chooseOperations(spec, o.only);
  } catch (err) {
    throw new NomadError((err as Error).message.replace("--only", `${CMD} add ${e.id} --only`), "usage");
  }
  const manifest: ListingManifest = {
    nomad: 1,
    id: e.id,
    name: e.title.slice(0, 40),
    description: (e.description || `${e.title} API.`).slice(0, 200),
    website: spec.base,
    server: { openapi: e.url },
    ...(spec.auth ? { key: { env: "NOMAD_OPENAPI_KEY" } } : {}),
    tools: ops.map((op) => ({ name: op.name, does: op.summary, ...(op.read ? {} : { money: true }) }))
  };
  return { manifest, api: { specFile: keepSpec(e.id, got.text), read: readOperations(ops, manifest.tools), hash: spec.hash, base: spec.base, title: spec.title, auth: !!spec.auth, authInfo: spec.auth, ops } };
}

/** Any API, for your own use: its operations as tools, nothing listed or checked by Nomad's site. */
export async function personalApi(src: string, o: { id?: string; only?: string[] }, fetchImpl: typeof fetch = fetch): Promise<{ manifest: ListingManifest; api: PreparedApi }> {
  const { text, from } = await readSpecSource(src, fetchImpl);
  let spec;
  try {
    spec = readSpec(parseSpecText(text), from, text);
  } catch (e) {
    throw new NomadError((e as Error).message, "validation");
  }
  let ops;
  try {
    ops = chooseOperations(spec, o.only);
  } catch (e) {
    throw new NomadError((e as Error).message, "usage");
  }
  const id = (o.id ?? new URL(spec.base).hostname.replace(/^(api|www)\./, "").split(".")[0])
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  if (!ID_RE.test(id)) throw new NomadError("Give it a name with --id, such as --id acme.", "usage");
  const manifest: ListingManifest = {
    nomad: 1,
    id,
    name: spec.title.slice(0, 40),
    description: `${spec.title} API, from its OpenAPI file.`.slice(0, 200),
    website: spec.base,
    server: { openapi: from },
    ...(spec.auth ? { key: { env: "NOMAD_OPENAPI_KEY" } } : {}),
    tools: ops.map((op) => ({ name: op.name, does: op.summary, ...(op.read ? {} : { money: true }) }))
  };
  return { manifest, api: { specFile: keepSpec(id, text), read: readOperations(ops, manifest.tools), hash: spec.hash, base: spec.base, title: spec.title, auth: !!spec.auth, authInfo: spec.auth, ops } };
}

/** How an API takes its key, in words. */
export const authText = (a: ApiAuth) =>
  !a ? ", no key" : a.type === "basic" ? ", signs in with a user name and password (give them as user:password)" : a.type === "query" ? `, key in the ${a.name} query parameter` : "token" in a && a.token ? ", an access token from the API's own sign-in (sent as a bearer token)" : `, key in the ${a.name} header`;

/** Asks for a key without showing it as it's typed. */
function askHidden(question: string): Promise<string> {
  return new Promise((done) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    const w = rl as unknown as { _writeToOutput: (s: string) => void; output: NodeJS.WriteStream };
    let asked = false;
    w._writeToOutput = (s: string) => {
      if (!asked) {
        w.output.write(s);
        asked = s.includes(question);
      }
    };
    rl.question(question, (a) => {
      rl.close();
      process.stdout.write("\n");
      done(a.trim());
    });
  });
}

const skillPath = (t: ConnectTarget, id: string) => (t.skill ? join(t.skill.root, "skills", id, "SKILL.md") : null);

export function registerAddCommands(program: Command, kit: CliKit) {
  const { run, out, confirm, EXIT } = kit;

  program
    .command("add [project]")
    .description("set up a listed project's agent tools in every agent app on this computer (see thenomad.website/add)")
    .option("--app <ids>", "only these apps (claude-code, codex, cursor, gemini-cli, openclaw, hermes, claude-desktop)")
    .option("--key", "set or replace the project's key, and nothing else")
    .option("--openapi <file-or-url>", "any API with an OpenAPI 3 file, for your own use (not listed on Nomad)")
    .option("--id <name>", "with --openapi: the name it gets in your apps")
    .option("--only <names>", "with --openapi: the operations or tags to offer (at most 60)")
    .option("--update", "bring what you added up to its latest checked listing (all of them, or the one named)")
    .option("--no-skill", "don't add the project's skill")
    .option("--dry-run", "only show what would change")
    .option("-y, --yes", "apply without asking")
    .addOption(new Option("--site <url>").hideHelp())
    .action((project: string | undefined, o) =>
      run(async () => {
        const site = siteOf(o);
        const added = readAdded();
        if (o.update) {
          const ids = project ? [project.toLowerCase()] : Object.keys(added);
          if (!ids.length) {
            print(out(), () => ["Nothing was added with nomad add on this computer yet."], { updated: [] });
            return EXIT.ok;
          }
          const results: { id: string; from: string; to: string; apps: string[]; ok: boolean; why?: string }[] = [];
          for (const id of ids) {
            const rec = added[id];
            if (!rec) {
              results.push({ id, from: "", to: "", apps: [], ok: false, why: "it wasn't added on this computer" });
              continue;
            }
            try {
              if (rec.openapi) {
                // Your own API: read again from where it came from.
                const p = await personalApi(rec.openapi.source, { id, only: rec.openapi.only });
                const steps = addPlan(p.manifest, nomadLaunch({ installRoot: kit.installRoot() }), rec.apps, p.api);
                const version = listingVersion(p.manifest, Date.now(), p.api.hash);
                if (!o.dryRun) {
                  const backups = join(guardDir(), "backups", new Date().toISOString().replace(/[:.]/g, "-"));
                  for (const s of steps.filter((s) => s.state === "update" || s.state === "add")) writeServer(asGuardTarget(s.target), id, s.entry, backups);
                  added[id] = { ...rec, name: p.manifest.name, version, at: new Date().toISOString() };
                }
                results.push({ id, from: rec.version, to: version, apps: steps.filter((s) => s.state !== "skip").map((s) => s.target.displayName), ok: true });
                continue;
              }
              const got = await fetchListing(rec.site || site, id);
              if (isDirectory(got)) {
                const p = await directoryApi(got.directory, { only: rec.directory?.only });
                const steps = addPlan(p.manifest, nomadLaunch({ installRoot: kit.installRoot() }), rec.apps, p.api);
                const version = listingVersion(p.manifest, Date.now(), p.api.hash);
                if (!o.dryRun) {
                  const backups = join(guardDir(), "backups", new Date().toISOString().replace(/[:.]/g, "-"));
                  for (const s of steps.filter((s) => s.state === "update" || s.state === "add")) writeServer(asGuardTarget(s.target), id, s.entry, backups);
                  added[id] = { ...rec, name: p.manifest.name, version, at: new Date().toISOString() };
                }
                results.push({ id, from: rec.version, to: version, apps: steps.filter((s) => s.state !== "skip").map((s) => s.target.displayName), ok: true });
                continue;
              }
              const l = got;
              if (l.status !== "listed") throw new Error(`its last check on Nomad didn't pass: ${l.problem ?? "unknown"}`);
              const lapi = "openapi" in l.manifest.server ? await listedApi(l) : undefined;
              const steps = addPlan(l.manifest, nomadLaunch({ installRoot: kit.installRoot() }), rec.apps, lapi);
              const version = listingVersion(l.manifest, l.checkedAt, lapi?.hash);
              if (!o.dryRun) {
                const backups = join(guardDir(), "backups", new Date().toISOString().replace(/[:.]/g, "-"));
                for (const s of steps.filter((s) => s.state === "update" || s.state === "add")) writeServer(asGuardTarget(s.target), id, s.entry, backups);
                if (o.skill !== false && l.skillText) for (const s of steps) {
                  const p = skillPath(s.target, id);
                  if (p && rec.skillApps.includes(s.target.app)) writeFileSync(p, l.skillText);
                }
                added[id] = { ...rec, name: l.manifest.name, version, checkedAt: l.checkedAt, at: new Date().toISOString() };
              }
              results.push({ id, from: rec.version, to: version, apps: steps.filter((s) => s.state !== "skip").map((s) => s.target.displayName), ok: true });
            } catch (e) {
              results.push({ id, from: rec.version, to: "", apps: [], ok: false, why: (e as Error).message });
            }
          }
          if (!o.dryRun) writeAdded(added);
          print(out(), () => [...results.map((r) => (r.ok ? `${green(o.dryRun ? "would update" : "updated")}  ${r.id}${r.from !== r.to ? ` ${r.from} to ${r.to}` : ", already current"} in ${r.apps.join(", ") || "no app"}` : `${red("not updated")}  ${r.id}: ${r.why}`)), ...(o.dryRun ? [dim(`Run ${CMD} add --update without --dry-run to apply.`)] : [dim("Restart each app to load the change.")])], { updated: results });
          return results.every((r) => r.ok) ? EXIT.ok : EXIT.error;
        }
        if (!project && !o.openapi) throw new NomadError("Name the project to add.", "usage", `For example: ${CMD} add acme, or ${CMD} add --openapi https://api.example.com/openapi.json. See what is listed at ${DEFAULT_SITE}/add`);

        let l: SiteListing | null = null;
        let m!: ListingManifest;
        let api: PreparedApi | undefined;
        let fromDirectory: DirectoryEntry | null = null;
        if (o.openapi) {
          const p = await personalApi(o.openapi, { id: o.id ?? project, only: list(o.only) });
          m = p.manifest;
          api = p.api;
        } else {
          const got = await fetchListing(site, project!);
          if (isDirectory(got)) {
            fromDirectory = got.directory;
            const p = await directoryApi(got.directory, { only: list(o.only) });
            m = p.manifest;
            api = p.api;
          } else l = got;
        }
        if (l) {
          m = l.manifest;
          if (l.status !== "listed") throw new NomadError(`${m.name}'s last check on Nomad didn't pass, so it can't be added until it does: ${l.problem ?? ""}`.trim(), "validation");
          if ("openapi" in m.server) api = await listedApi(l);
        }

        if (o.key) {
          if (!m.key) throw new NomadError(`${m.name} doesn't use a key.`, "usage");
          if (!process.stdin.isTTY || out().json) throw new NomadError("Setting a key needs this terminal, so the key never shows anywhere.", "approval-required", `Run ${CMD} add ${m.id} --key in a terminal.`);
          const a = api?.authInfo;
          const restart = "package" in m.server ? " Restart each app to use it." : " It's used from the next call, with no restart.";
          if (a && a.type === "header" && a.token) {
            // An OAuth API: the access token, and what renews it when it runs out.
            const access = await askHidden(`${m.name} access token: `);
            if (!access) return EXIT.ok;
            const refresh = await askHidden("Refresh token, so Nomad can renew the access token when it runs out (Enter to skip): ");
            let cred: TokenCredential = { kind: "oauth", access_token: access };
            if (refresh) {
              let tokenUrl = a.tokenUrl ?? "";
              if (!tokenUrl) tokenUrl = (await askHidden("The API's token address (https://...): ")).trim();
              if (!/^https:\/\/\S+$/.test(tokenUrl)) throw new NomadError("The token address must start with https://.", "usage");
              const clientId = await askHidden("Your app's client ID (Enter if none): ");
              const clientSecret = await askHidden("Your app's client secret (Enter if none): ");
              cred = { ...cred, refresh_token: refresh, token_url: tokenUrl, ...(clientId ? { client_id: clientId } : {}), ...(clientSecret ? { client_secret: clientSecret } : {}) };
            }
            saveCredential(m.id, cred);
            print(out(), () => [`${green("Saved.")} ${m.name}'s sign-in is kept on this computer, readable only by you.${restart}`, dim(refresh ? "When the access token runs out, Nomad renews it with the refresh token and tries the call again." : "Without a refresh token, set a new access token with this command when it runs out.")], { key: "saved", refresh: !!refresh });
            return EXIT.ok;
          }
          const k = await askHidden(`${m.name} ${a?.type === "basic" ? "user name and password, as user:password" : "key"}${m.key.where ? ` (from ${m.key.where})` : ""}: `);
          if (!k) return EXIT.ok;
          saveKey(m.id, k);
          print(out(), () => [`${green("Saved.")} ${m.name}'s key is kept on this computer, readable only by you.${restart}`], { key: "saved" });
          return EXIT.ok;
        }

        const steps = addPlan(m, nomadLaunch({ installRoot: kit.installRoot() }), list(o.app), api);
        const writing = steps.filter((s) => s.state === "add" || s.state === "update");
        const read = api ? api.read : readTools(m);
        const money = api ? m.tools.map((t) => t.name).filter((n) => !api!.read.includes(n)) : moneyTools(m);
        const skills = o.skill !== false && l?.skillText ? steps.filter((s) => s.state !== "skip" && skillPath(s.target, m.id)) : [];
        const where = "package" in m.server ? `Runs on this computer: ${m.server.package}@${m.server.version} from npm.` : "url" in m.server ? `Hosted at ${m.server.url}.` : `The ${api?.title ?? "API"} API at ${api?.base}, through its OpenAPI file: Nomad serves its ${m.tools.length} operations on this computer, and your key goes only to the API.`;
        const lines = () => [
          `${bold(m.name)}: ${m.description}`,
          dim(
            l
              ? `Listed by ${l.domain} itself and checked automatically by Nomad on ${new Date(l.checkedAt).toISOString().slice(0, 10)}. Nomad hasn't reviewed it by hand.`
              : fromDirectory
                ? `From the public APIs.guru directory, not listed by ${fromDirectory.key.split(":")[0]} itself. Nomad checked this exact file automatically. API definitions supplied by APIs.guru.`
                : "Your own API, from its OpenAPI file. It isn't listed on Nomad, and Nomad's site never sees it."
          ),
          "",
          `${where} It starts through Nomad Guard.`,
          ...(read.length ? [`Reads, let through: ${read.join(", ")}.`] : []),
          ...(money.length ? [`Checked against your limits by Nomad Guard: ${money.join(", ")}.`] : []),
          ...(m.key ? [m.key.optional ? `A key is optional${m.key.where ? ` (from ${m.key.where})` : ""}.` : `It needs a key${m.key.where ? ` from ${m.key.where}` : ""}${hasKey(m.id) ? ", which you've already set" : ""}.`] : []),
          "",
          ...(steps.length ? steps.map((s) => `${s.state === "add" ? green("add   ") : s.state === "update" ? green("update") : s.state === "same" ? dim("same  ") : yellow("leave ")}  ${s.target.displayName}${s.why ? dim(`: ${s.why}`) : ""}`) : [yellow("No agent app was found on this computer. Name one with --app.")]),
          ...(skills.length ? [dim(`Its skill goes into ${skills.map((s) => s.target.displayName).join(", ")}.`)] : [])
        ];
        if (o.dryRun || !writing.length) {
          print(out(), () => [...lines(), "", writing.length ? dim(`Preview only. Run again without --dry-run to apply.`) : "Nothing to change."], { listing: { id: m.id, name: m.name, domain: l?.domain ?? null }, apps: steps.map((s) => ({ app: s.target.app, state: s.state, why: s.why ?? null })), read, money });
          return EXIT.ok;
        }
        if (!out().json) print(out(), lines, null);
        if (!o.yes) {
          if (!process.stdin.isTTY) throw new NomadError("Not running interactively.", "approval-required", "Add --yes to apply without a prompt.");
          if (!(await confirm(bold("Go ahead?"), true))) return EXIT.approval;
        }
        const backups = join(guardDir(), "backups", new Date().toISOString().replace(/[:.]/g, "-"));
        const done = writing.map((s) => {
          try {
            writeServer(asGuardTarget(s.target), m.id, s.entry, backups);
            return { app: s.target.app, name: s.target.displayName, ok: true, restart: s.target.restart.replace(/load Nomad/, `load ${m.name}`) };
          } catch (e) {
            return { app: s.target.app, name: s.target.displayName, ok: false, why: (e as Error).message, restart: "" };
          }
        });
        const skillApps: ConnectApp[] = [];
        for (const s of skills) {
          const p = skillPath(s.target, m.id)!;
          try {
            mkdirSync(dirname(p), { recursive: true });
            writeFileSync(p, l!.skillText!);
            skillApps.push(s.target.app);
          } catch {
            // The server is what matters; the skill is a help.
          }
        }
        const ok = done.filter((d) => d.ok);
        const prev = readAdded();
        const rec: AddedRecord = { id: m.id, name: m.name, version: listingVersion(m, l?.checkedAt ?? Date.now(), api?.hash), checkedAt: l?.checkedAt ?? Date.now(), ...(o.openapi ? { openapi: { source: o.openapi, only: list(o.only) } } : {}), ...(fromDirectory ? { directory: { key: fromDirectory.key, only: list(o.only) } } : {}), apps: [...new Set([...(prev[m.id]?.apps ?? []), ...ok.map((d) => d.app)])], skillApps: [...new Set([...(prev[m.id]?.skillApps ?? []), ...skillApps])], at: new Date().toISOString(), site: l || fromDirectory ? site : "" };
        if (ok.length) writeAdded({ ...prev, [m.id]: rec });

        let keyNote: string[] = [];
        if (m.key && !m.key.optional && !hasKey(m.id) && ok.length) {
          const oauth = api?.authInfo?.type === "header" && api.authInfo.token;
          if (oauth) keyNote = [yellow(`Set its sign-in before it works (an access token, and a refresh token so Nomad can renew it): ${CMD} add ${m.id} --key`)];
          else if (process.stdin.isTTY && !out().json && !o.yes) {
            const k = await askHidden(`${m.name} ${api?.authInfo?.type === "basic" ? "user name and password, as user:password" : "key"}${m.key.where ? ` (from ${m.key.where})` : ""}, or Enter to set it later: `);
            if (k) {
              saveKey(m.id, k);
              keyNote = [dim(`Its key is kept on this computer, readable only by you.`)];
            }
          }
          if (!hasKey(m.id) && !oauth) keyNote = [yellow(`It needs its key before it works: ${CMD} add ${m.id} --key`)];
        }
        print(
          out(),
          () => [
            ...done.map((d) => `${d.ok ? green("added") : red("failed")}  ${m.name} in ${d.name}${d.ok ? "" : `: ${d.why}`}`),
            ...keyNote,
            "",
            ...ok.map((d) => dim(d.restart)),
            dim(`Backups of changed files: ${displayPath(backups)}. Take it out with ${CMD} remove ${m.id}.`)
          ],
          { added: done.map(({ restart: _r, ...d }) => d), skill: skillApps, keySet: m.key ? hasKey(m.id) : null }
        );
        return done.every((d) => d.ok) ? EXIT.ok : EXIT.error;
      })
    );

  program
    .command("remove <project>")
    .description("take a project added with nomad add out of every app, with its skill and key")
    .option("--keep-key", "keep its key on this computer")
    .option("-y, --yes", "apply without asking")
    .action((project: string, o) =>
      run(async () => {
        const id = project.toLowerCase();
        const added = readAdded();
        const targets = connectTargets().filter((t) => t.detected || added[id]?.apps.includes(t.app));
        const found = targets.filter((t) => {
          try {
            const e = serversAt(asGuardTarget(t))?.[id];
            return !!e && isListingEntry(e);
          } catch {
            return false;
          }
        });
        const skills = targets.map((t) => skillPath(t, id)).filter((p): p is string => !!p && existsSync(p) && !!added[id]?.skillApps.length);
        if (!found.length && !skills.length && !added[id]) {
          print(out(), () => [`Nothing named ${id} was added with nomad add on this computer.`], { removed: [] });
          return EXIT.ok;
        }
        if (!out().json) print(out(), () => [bold(`Take ${added[id]?.name ?? id} out of:`), ...found.map((t) => `  ${t.displayName}`), ...(skills.length ? [dim(`  and its skill (${skills.length})`)] : [])], null);
        if (!o.yes) {
          if (!process.stdin.isTTY) throw new NomadError("Not running interactively.", "approval-required", "Add --yes to apply without a prompt.");
          if (!(await confirm(bold("Go ahead?"), true))) return EXIT.approval;
        }
        const backups = join(guardDir(), "backups", new Date().toISOString().replace(/[:.]/g, "-"));
        const done = found.map((t) => {
          try {
            writeServer(asGuardTarget(t), id, null, backups);
            return { app: t.displayName, ok: true };
          } catch (e) {
            return { app: t.displayName, ok: false, why: (e as Error).message };
          }
        });
        for (const p of skills) rmSync(dirname(p), { recursive: true, force: true });
        if (!o.keepKey) removeKey(id);
        rmSync(join(specsDir(), `${id}.openapi`), { force: true });
        const rest = { ...added };
        delete rest[id];
        writeAdded(rest);
        print(out(), () => [...done.map((d) => `${d.ok ? green("removed") : red("failed")}  ${id} from ${d.app}${d.ok ? "" : `: ${d.why}`}`), dim(o.keepKey ? "Its key stays on this computer." : "Its key was deleted from this computer."), dim("Restart each app to finish.")], { removed: done, keyKept: !!o.keepKey });
        return done.every((d) => d.ok) ? EXIT.ok : EXIT.error;
      })
    );

  program
    .command("search <words...>")
    .description("find APIs and listed projects to add, by what they do (such as: nomad search weather)")
    .option("--limit <n>", "how many to show", "12")
    .addOption(new Option("--site <url>").hideHelp())
    .action((words: string[], o) =>
      run(async () => {
        const site = siteOf(o);
        const q = words.join(" ").slice(0, 100);
        let r: Response;
        try {
          r = await fetch(`${site}/api/directory?q=${encodeURIComponent(q)}&limit=${Math.max(1, Math.min(40, Number(o.limit) || 12))}`, { signal: AbortSignal.timeout(20_000) });
        } catch (e) {
          throw new NomadError(`Nomad's site didn't answer (${(e as Error).message}).`, "network");
        }
        const j = (await r.json().catch(() => ({}))) as { listed?: { id: string; name: string; description: string; domain: string }[]; apis?: { id: string; name: string; description: string; tools: number; reads: number; needsKey: boolean; parts: string[] }[]; total?: number; error?: string };
        if (!r.ok) throw new NomadError(j.error ?? `Nomad's site answered ${r.status}.`, "network");
        const listed = j.listed ?? [];
        const apis = j.apis ?? [];
        print(
          out(),
          () => [
            ...(listed.length ? [bold("Listed on Nomad"), ...listed.map((l) => `  ${l.id.padEnd(22)} ${l.name}: ${dim(l.description.slice(0, 80))}`), ""] : []),
            ...(apis.length
              ? [bold("Public APIs"), ...apis.map((a) => `  ${a.id.padEnd(22)} ${a.name}${dim(`  ${a.tools} tools${a.needsKey ? ", key" : ", no key"}${a.tools > 60 ? `; choose with --only (${a.parts.slice(0, 3).join(", ")})` : ""}`)}`), "", dim("API definitions supplied by APIs.guru.")]
              : [`Nothing matched "${q}".`]),
            "",
            dim(`Add one with ${CMD} add <name>.`)
          ],
          j
        );
        return EXIT.ok;
      })
    );

  const openapi = program.command("openapi").description("any API with an OpenAPI 3 file, as agent tools");
  openapi
    .command("tools <file-or-url>")
    .description("the tools an OpenAPI file gives agents, as nomad.json and nomad add name them")
    .action((src: string) =>
      run(async () => {
        const { text, from } = await readSpecSource(src);
        let spec;
        try {
          spec = readSpec(parseSpecText(text), from, text);
        } catch (e) {
          throw new NomadError((e as Error).message, "validation");
        }
        const reads = new Set(readOperations(spec.operations));
        print(
          out(),
          () => [
            `${bold(spec.title)}${spec.version ? ` ${spec.version}` : ""} at ${spec.base}: ${spec.operations.length} operation${spec.operations.length === 1 ? "" : "s"}${authText(spec.auth)}.`,
            "",
            ...spec.operations.map((op) => `${reads.has(op.name) ? dim("read   ") : yellow("guarded")}  ${op.name}  ${dim(`${op.method.toUpperCase()} ${op.path}: ${op.summary}`)}`),
            "",
            dim(spec.operations.length > MAX_OPENAPI_TOOLS ? `More than ${MAX_OPENAPI_TOOLS}: choose some with --only when you add it.` : `Add it for yourself: ${CMD} add --openapi ${src}`)
          ],
          { title: spec.title, base: spec.base, auth: spec.auth?.type ?? null, tools: spec.operations.map((op) => ({ name: op.name, method: op.method, path: op.path, summary: op.summary, read: reads.has(op.name) })) }
        );
        return EXIT.ok;
      })
    );
  openapi
    .command("serve", { hidden: true })
    .requiredOption("--spec <file>")
    .option("--only <names>")
    .option("--key-id <id>")
    .action((o) =>
      run(async () => {
        const { openapiServe } = await import("./openapi-serve");
        return openapiServe({ spec: o.spec, only: list(o.only), keyId: o.keyId });
      })
    );

  const listing = program.command("listing").description("for projects: check your nomad.json before you serve it");
  listing
    .command("check [file]")
    .description("check a nomad.json against Nomad's listing rules (default: ./nomad.json)")
    .option("--domain <domain>", "the domain you'll serve it from (default: the website's)")
    .action((file: string | undefined, o) =>
      run(async () => {
        const path = file ?? "nomad.json";
        if (!existsSync(path)) throw new NomadError(`No ${path} here.`, "not-found", `Write one: ${DEFAULT_SITE}/docs/add`);
        let raw: unknown;
        try {
          raw = JSON.parse(readFileSync(path, "utf8"));
        } catch (e) {
          throw new NomadError(`${path} isn't JSON (${(e as Error).message}).`, "validation");
        }
        let domain = o.domain ? validDomain(o.domain) : null;
        if (!domain && raw && typeof raw === "object" && typeof (raw as { website?: unknown }).website === "string") {
          try {
            domain = validDomain(new URL((raw as { website: string }).website).hostname);
          } catch {
            domain = null;
          }
        }
        if (!domain) throw new NomadError("Say which domain you'll serve it from.", "usage", `${CMD} listing check ${path} --domain acme.xyz`);
        const { manifest: m, problems } = parseManifest(raw, domain);
        if (!m) {
          print(out(), () => [red(`${path} doesn't pass yet:`), ...problems.map((p) => `  ${p}`)], { ok: false, problems });
          return EXIT.usage;
        }
        print(
          out(),
          () => [
            `${green("Passes.")} ${m.name} (${m.id}), ${m.tools.length} tool${m.tools.length === 1 ? "" : "s"}.`,
            ...(readTools(m).length ? [dim(`Let through as reads: ${readTools(m).join(", ")}.`)] : []),
            ...(moneyTools(m).length ? [dim(`Checked by Nomad Guard: ${moneyTools(m).join(", ")}.`)] : []),
            "",
            `Serve it at https://${domain}/.well-known/nomad.json, then list it at ${DEFAULT_SITE}/add.`,
            dim("Nomad also checks the live server (or the npm version), the skill, and runs Venin over the descriptions.")
          ],
          { ok: true, id: m.id, read: readTools(m), money: moneyTools(m) }
        );
        return EXIT.ok;
      })
    );
}
