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
import { dirname, join } from "node:path";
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
  serversAt,
  validDomain,
  writeAdded,
  writeServer,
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
  checks: { kind: "hosted" | "npm" };
};

const siteOf = (o: { site?: string }) => (typeof o.site === "string" && /^https?:\/\/[^\s/]+$/.test(o.site) ? o.site : process.env.NOMAD_SITE?.trim() || DEFAULT_SITE);

export async function fetchListing(site: string, id: string, fetchImpl: typeof fetch = fetch): Promise<SiteListing> {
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
  // The site checked it, and the rules are checked here too, against the domain it was listed from.
  const again = parseManifest(j.manifest, j.domain);
  if (!again.manifest) throw new NomadError(`The listing for "${q}" didn't pass Nomad's rules here: ${again.problems[0]}`, "validation");
  return { ...j, manifest: again.manifest };
}

const asGuardTarget = (t: ConnectTarget): GuardTarget => ({ app: t.app, displayName: t.displayName, scope: "user", config: t.config, format: t.format, keyPath: t.keyPath.slice(0, -1) });

type Step = { target: ConnectTarget; state: "add" | "update" | "same" | "skip"; why?: string; entry: Record<string, unknown> };

/** What adding a listing would write, app by app. */
export function addPlan(m: ListingManifest, launch: { command: string; args: string[] }, apps?: string[]): Step[] {
  const targets = connectTargets().filter((t) => (apps?.length ? apps.includes(t.app) : t.detected));
  return targets.map((target) => {
    const entry = listingEntry(target.app, m, launch);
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
              const l = await fetchListing(rec.site || site, id);
              if (l.status !== "listed") throw new Error(`its last check on Nomad didn't pass: ${l.problem ?? "unknown"}`);
              const steps = addPlan(l.manifest, nomadLaunch({ installRoot: kit.installRoot() }), rec.apps);
              const version = listingVersion(l.manifest, l.checkedAt);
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
        if (!project) throw new NomadError("Name the project to add.", "usage", `For example: ${CMD} add acme. See what is listed at ${DEFAULT_SITE}/add`);

        const l = await fetchListing(site, project);
        const m = l.manifest;
        if (l.status !== "listed") throw new NomadError(`${m.name}'s last check on Nomad didn't pass, so it can't be added until it does: ${l.problem ?? ""}`.trim(), "validation");

        if (o.key) {
          if (!m.key) throw new NomadError(`${m.name} doesn't use a key.`, "usage");
          if (!process.stdin.isTTY || out().json) throw new NomadError("Setting a key needs this terminal, so the key never shows anywhere.", "approval-required", `Run ${CMD} add ${m.id} --key in a terminal.`);
          const k = await askHidden(`${m.name} key${m.key.where ? ` (from ${m.key.where})` : ""}: `);
          if (!k) return EXIT.ok;
          saveKey(m.id, k);
          print(out(), () => [`${green("Saved.")} ${m.name}'s key is kept on this computer, readable only by you. Restart each app to use it.`], { key: "saved" });
          return EXIT.ok;
        }

        const steps = addPlan(m, nomadLaunch({ installRoot: kit.installRoot() }), list(o.app));
        const writing = steps.filter((s) => s.state === "add" || s.state === "update");
        const read = readTools(m);
        const money = moneyTools(m);
        const skills = o.skill !== false && l.skillText ? steps.filter((s) => s.state !== "skip" && skillPath(s.target, m.id)) : [];
        const lines = () => [
          `${bold(m.name)}: ${m.description}`,
          dim(`Listed by ${l.domain} itself and checked automatically by Nomad on ${new Date(l.checkedAt).toISOString().slice(0, 10)}. Nomad hasn't reviewed it by hand.`),
          "",
          `${"package" in m.server ? `Runs on this computer: ${m.server.package}@${m.server.version} from npm.` : `Hosted at ${m.server.url}.`} It starts through Nomad Guard.`,
          ...(read.length ? [`Reads, let through: ${read.join(", ")}.`] : []),
          ...(money.length ? [`Checked against your limits by Nomad Guard: ${money.join(", ")}.`] : []),
          ...(m.key ? [m.key.optional ? `A key is optional${m.key.where ? ` (from ${m.key.where})` : ""}.` : `It needs a key${m.key.where ? ` from ${m.key.where}` : ""}${hasKey(m.id) ? ", which you've already set" : ""}.`] : []),
          "",
          ...(steps.length ? steps.map((s) => `${s.state === "add" ? green("add   ") : s.state === "update" ? green("update") : s.state === "same" ? dim("same  ") : yellow("leave ")}  ${s.target.displayName}${s.why ? dim(`: ${s.why}`) : ""}`) : [yellow("No agent app was found on this computer. Name one with --app.")]),
          ...(skills.length ? [dim(`Its skill goes into ${skills.map((s) => s.target.displayName).join(", ")}.`)] : [])
        ];
        if (o.dryRun || !writing.length) {
          print(out(), () => [...lines(), "", writing.length ? dim(`Preview only. Run ${CMD} add ${m.id} without --dry-run to apply.`) : "Nothing to change."], { listing: { id: m.id, name: m.name, domain: l.domain }, apps: steps.map((s) => ({ app: s.target.app, state: s.state, why: s.why ?? null })), read, money });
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
            writeFileSync(p, l.skillText!);
            skillApps.push(s.target.app);
          } catch {
            // The server is what matters; the skill is a help.
          }
        }
        const ok = done.filter((d) => d.ok);
        const prev = readAdded();
        const rec: AddedRecord = { id: m.id, name: m.name, version: listingVersion(m, l.checkedAt), checkedAt: l.checkedAt, apps: [...new Set([...(prev[m.id]?.apps ?? []), ...ok.map((d) => d.app)])], skillApps: [...new Set([...(prev[m.id]?.skillApps ?? []), ...skillApps])], at: new Date().toISOString(), site };
        if (ok.length) writeAdded({ ...prev, [m.id]: rec });

        let keyNote: string[] = [];
        if (m.key && !m.key.optional && !hasKey(m.id) && ok.length) {
          if (process.stdin.isTTY && !out().json && !o.yes) {
            const k = await askHidden(`${m.name} key${m.key.where ? ` (from ${m.key.where})` : ""}, or Enter to set it later: `);
            if (k) {
              saveKey(m.id, k);
              keyNote = [dim(`Its key is kept on this computer, readable only by you.`)];
            }
          }
          if (!hasKey(m.id)) keyNote = [yellow(`It needs its key before it works: ${CMD} add ${m.id} --key`)];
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
        const rest = { ...added };
        delete rest[id];
        writeAdded(rest);
        print(out(), () => [...done.map((d) => `${d.ok ? green("removed") : red("failed")}  ${id} from ${d.app}${d.ok ? "" : `: ${d.why}`}`), dim(o.keepKey ? "Its key stays on this computer." : "Its key was deleted from this computer."), dim("Restart each app to finish.")], { removed: done, keyKept: !!o.keepKey });
        return done.every((d) => d.ok) ? EXIT.ok : EXIT.error;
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
