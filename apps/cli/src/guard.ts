/**
 * The nomad guard commands: set up Nomad Guard in front of an agent's money tools, show what it guards and what it
 * did today, let one tool through, take it out again, and opt in to showing guarded actions on Nomad Live.
 */
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import type { Command } from "commander";
import { NomadError } from "@nomad/core";
import { displayPath } from "@nomad/core/node";
import { guardDir, guardPlan, nomadLaunch, readDay, readPolicy, unwrapEntry, usage, wrapEntry, writePolicy, writeServer, isListingEntry, type GuardItem, type GuardPolicy } from "@nomad/migration";
import { CMD, bold, dim, green, print, red, table, yellow } from "./format";
import type { CliKit } from "./home";
import { guardRun } from "./guard-run";

const LIVE_URL = process.env.NOMAD_GUARD_LIVE_URL || "https://www.thenomad.website/api/guard";
const list = (v?: string) => (v ? v.split(",").map((s) => s.trim()).filter(Boolean) : undefined);
const money = (n: number) => `$${n % 1 ? n.toFixed(2) : n}`;
const where = (i: GuardItem) => `${i.target.displayName}${i.target.scope === "project" ? " (this project)" : ""}`;

function limitsText(p: GuardPolicy): string[] {
  return [
    `Up to ${money(p.perActionUsd)} an action, ${money(p.perDayUsd)} a day, ${p.actionsPerDay} money action${p.actionsPerDay === 1 ? "" : "s"} a day.`,
    p.unpriced === "block" ? "A money action whose size Nomad can't read is refused, unless you allow that tool." : "A money action whose size Nomad can't read goes through, counted against the actions a day.",
    "Transfers, withdrawals and anything that reveals a key are refused unless you allow that tool."
  ];
}

export function registerGuardCommands(program: Command, kit: CliKit) {
  const { run, out, confirm, EXIT } = kit;
  const guard = program
    .command("guard")
    .description("put Nomad's spending limits in front of your agent's money tools, in every app")
    .option("--per-action <usd>", "the most one money action may spend, in dollars")
    .option("--per-day <usd>", "the most all money actions may spend in a day, in dollars")
    .option("--actions <n>", "money actions a day")
    .option("--unpriced <rule>", "a money action whose size can't be read: block (default) or count")
    // --servers, not --server: commander gives a parent's options to it wherever they appear, and run has --server.
    .option("--servers <names>", "only these servers (comma separated); named servers are guarded even if they don't look like money")
    .option("--app <ids>", "only these apps (claude-code, codex, cursor, gemini-cli, openclaw, hermes, claude-desktop)")
    .option("--project <dir>", "the project folder whose settings are checked too (default: this folder)")
    .option("--dry-run", "only show what would change")
    .option("-y, --yes", "apply without asking");

  guard.action((o) =>
    run(async () => {
      const before = readPolicy();
      const policy: GuardPolicy = {
        ...before,
        ...(o.perAction !== undefined ? { perActionUsd: Number(o.perAction) } : {}),
        ...(o.perDay !== undefined ? { perDayUsd: Number(o.perDay) } : {}),
        ...(o.actions !== undefined ? { actionsPerDay: Number(o.actions) } : {}),
        ...(o.unpriced !== undefined ? { unpriced: o.unpriced === "count" ? "count" : "block" } : {})
      };
      if (o.unpriced !== undefined && o.unpriced !== "count" && o.unpriced !== "block") throw new NomadError("--unpriced is block or count.", "usage");
      const items = guardPlan({ project: o.project, apps: list(o.app), only: list(o.servers) });
      const wrap = items.filter((i) => i.state === "wrap");
      const shown = () => [
        bold("Nomad Guard"),
        ...limitsText(policy).map((l) => dim(l)),
        "",
        items.length
          ? table(
              items.map((i) => [i.name, where(i), i.state === "wrap" ? green("guard") : i.state === "guarded" ? dim("guarded") : yellow("leave"), dim(i.why)]),
              ["Server", "App", "", "Why"]
            )
          : "No MCP servers were found in your apps.",
        ""
      ];
      if (o.dryRun || !wrap.length) {
        print(out(), () => [...shown(), wrap.length ? dim(`Run ${CMD} guard without --dry-run to apply.`) : items.some((i) => i.state === "guarded") ? "Everything that can move money is guarded already." : "Nothing to guard."], { policy, servers: items.map(({ target, name, state, vendor, why }) => ({ app: target.app, scope: target.scope, config: target.config, name, state, vendor, why })) });
        if (!o.dryRun && (o.perAction !== undefined || o.perDay !== undefined || o.actions !== undefined || o.unpriced !== undefined)) writePolicy(policy);
        return EXIT.ok;
      }
      if (!out().json) print(out(), shown, null);
      if (!o.yes) {
        if (!process.stdin.isTTY) throw new NomadError("Not running interactively.", "approval-required", "Add --yes to apply without a prompt, or --dry-run to preview.");
        if (!(await confirm(bold(`Guard ${wrap.length} server${wrap.length === 1 ? "" : "s"}?`), true))) {
          process.stderr.write("Nothing was changed.\n");
          return EXIT.approval;
        }
      }
      writePolicy(policy);
      const launch = nomadLaunch({ installRoot: kit.installRoot() });
      const home = kit.home();
      const withHome = { command: launch.command, args: [...launch.args, ...(home ? ["--home", home] : [])] };
      const backups = join(guardDir(), "backups", new Date().toISOString().replace(/[:.]/g, "-"));
      const done: { name: string; app: string; ok: boolean; why?: string }[] = [];
      for (const i of wrap) {
        try {
          writeServer(i.target, i.name, wrapEntry(i.target.app, i.name, i.entry, withHome, i.vendor), backups);
          done.push({ name: i.name, app: where(i), ok: true });
        } catch (e) {
          done.push({ name: i.name, app: where(i), ok: false, why: (e as Error).message });
        }
      }
      print(
        out(),
        () => [
          ...done.map((d) => `${d.ok ? green("guarded") : red("failed")}  ${d.name} in ${d.app}${d.why ? `: ${d.why}` : ""}`),
          "",
          "Start a new session in each app to load the guard.",
          dim(`See what it did: ${CMD} guard status    Take it out: ${CMD} guard off`),
          dim(`Backups of the changed files: ${displayPath(backups)}`)
        ],
        { policy, guarded: done, backups }
      );
      return done.every((d) => d.ok) ? EXIT.ok : EXIT.error;
    })
  );

  guard
    .command("status")
    .description("what Nomad Guard guards, its limits, and what it did today")
    .option("--project <dir>", "the project folder whose settings are checked too")
    .action((sub) =>
      run(async () => {
        const o = { ...guard.opts(), ...sub };
        const p = readPolicy();
        const items = guardPlan({ project: o.project }).filter((i) => i.state === "guarded");
        const day = readDay();
        const u = usage(day);
        const refused = day.filter((e) => !e.ok).slice(-5);
        print(
          out(),
          () => [
            bold("Nomad Guard"),
            ...limitsText(p).map((l) => dim(l)),
            "",
            items.length ? table(items.map((i) => [i.name, where(i), i.vendor ?? ""]), ["Guarded server", "App", "Service"]) : `Nothing is guarded. Run ${CMD} guard to set it up.`,
            "",
            `Today (UTC): ${u.actions} of ${p.actionsPerDay} actions, ${money(Math.round(u.usd * 100) / 100)} of ${money(p.perDayUsd)} read in dollars, ${u.refused} refused.`,
            ...(refused.length ? ["", "Last refused:", ...refused.map((e) => dim(`  ${e.at.slice(11, 16)} ${e.server} ${e.tool}: ${e.why ?? ""}`))] : []),
            ...(Object.keys(p.allow).length ? ["", "Let through:", ...Object.entries(p.allow).flatMap(([s, t]) => Object.entries(t).map(([tool, r]) => dim(`  ${s} ${tool}${r === "read" ? " (not counted)" : ""}`)))] : []),
            ...(p.live ? ["", `Shown on Nomad Live as "${p.live.name}".`] : [])
          ],
          { policy: { ...p, live: p.live ? { id: p.live.id, name: p.live.name } : null }, guarded: items.map((i) => ({ app: i.target.app, scope: i.target.scope, name: i.name, vendor: i.vendor })), today: { ...u, refusedRecent: refused } }
        );
        return EXIT.ok;
      })
    );

  guard
    .command("allow <server> <tool>")
    .description("let one tool through Nomad Guard, still counted against the actions a day (--read: not counted)")
    .option("--read", "the tool only reads: let it through without counting it")
    .action((server: string, tool: string, o) =>
      run(async () => {
        if (!/^[\w.@:-]{1,80}$/.test(server) || !/^[\w.:-]{1,80}$/.test(tool)) throw new NomadError("Give the server and tool names as Nomad Guard shows them.", "usage");
        const p = readPolicy();
        p.allow[server] = { ...(p.allow[server] ?? {}), [tool]: o.read ? "read" : "allow" };
        writePolicy(p);
        print(out(), () => [`${green("Allowed")} ${tool} on ${server}${o.read ? ", not counted." : ", counted against your actions a day and checked against your dollar limits when its size can be read."}`, dim(`Undo: ${CMD} guard deny ${server} ${tool}`)], { server, tool, rule: o.read ? "read" : "allow" });
        return EXIT.ok;
      })
    );

  guard
    .command("deny <server> <tool>")
    .description("undo nomad guard allow for one tool")
    .action((server: string, tool: string) =>
      run(async () => {
        const p = readPolicy();
        if (p.allow[server]) {
          delete p.allow[server][tool];
          if (!Object.keys(p.allow[server]).length) delete p.allow[server];
        }
        writePolicy(p);
        print(out(), () => [`${tool} on ${server} is back under Nomad Guard's normal rules.`], { server, tool });
        return EXIT.ok;
      })
    );

  guard
    .command("off")
    .description("take Nomad Guard out of your apps again (each server goes back as it was)")
    .option("--servers <names>", "only these servers")
    .option("--app <ids>", "only these apps")
    .option("--project <dir>", "the project folder whose settings are checked too")
    .option("-y, --yes", "apply without asking")
    .action((sub) =>
      run(async () => {
        // Options named like nomad guard's own (--yes, --app, --project) are read from both.
        const o = { ...guard.opts(), ...sub };
        // Tools added with nomad add start through the guard by design: nomad remove takes those out.
        const items = guardPlan({ project: o.project, apps: list(o.app), only: list(o.servers) }).filter((i) => i.state === "guarded" && !isListingEntry(i.entry));
        if (!items.length) {
          print(out(), () => ["Nothing is guarded."], { removed: [] });
          return EXIT.ok;
        }
        if (!out().json) print(out(), () => [bold("Take Nomad Guard out of:"), ...items.map((i) => `  ${i.name} in ${where(i)}`)], null);
        if (!o.yes) {
          if (!process.stdin.isTTY) throw new NomadError("Not running interactively.", "approval-required", "Add --yes to apply without a prompt.");
          if (!(await confirm(bold("Go ahead?"), true))) return EXIT.approval;
        }
        const backups = join(guardDir(), "backups", new Date().toISOString().replace(/[:.]/g, "-"));
        const done = items.map((i) => {
          try {
            writeServer(i.target, i.name, unwrapEntry(i.target.app, i.entry), backups);
            return { name: i.name, app: where(i), ok: true };
          } catch (e) {
            return { name: i.name, app: where(i), ok: false, why: (e as Error).message };
          }
        });
        print(out(), () => [...done.map((d) => `${d.ok ? green("restored") : red("failed")}  ${d.name} in ${d.app}${"why" in d && d.why ? `: ${d.why}` : ""}`), "", "Start a new session in each app to load the change. Your limits stay saved for next time."], { removed: done });
        return done.every((d) => d.ok) ? EXIT.ok : EXIT.error;
      })
    );

  guard
    .command("live")
    .description("show what Nomad Guard decides on Nomad Live (opt in), or stop")
    .option("--name <name>", "the name shown on Nomad Live")
    .option("--off", "stop showing it")
    .action((o) =>
      run(async () => {
        const p = readPolicy();
        if (o.off) {
          p.live = null;
          writePolicy(p);
          print(out(), () => ["Nomad Guard no longer reports to Nomad Live."], { live: false });
          return EXIT.ok;
        }
        const name = String(o.name ?? "").replace(/\s+/g, " ").trim();
        if (!/^[A-Za-z0-9][A-Za-z0-9 ._-]{1,31}$/.test(name)) throw new NomadError("Give a name of 2 to 32 letters, digits and spaces with --name.", "usage");
        const secret = randomBytes(32).toString("hex");
        const r = await fetch(`${LIVE_URL}/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name, secret }), signal: AbortSignal.timeout(15000) }).catch((e) => e as Error);
        if (r instanceof Error) throw new NomadError(`Nomad Live could not be reached: ${r.message}`, "network");
        const j = (await r.json().catch(() => ({}))) as { id?: string; error?: string };
        if (!r.ok || !j.id) throw new NomadError(j.error ?? `Nomad Live answered HTTP ${r.status}.`, "network");
        p.live = { id: j.id, secret, name };
        writePolicy(p);
        print(out(), () => [`${green("On.")} What Nomad Guard decides now shows on thenomad.website/live as "${name}": the service, the tool, allowed or refused, and the dollars when known. Never arguments, addresses or keys.`, dim(`Stop: ${CMD} guard live --off`)], { live: true, id: j.id, name });
        return EXIT.ok;
      })
    );

  // The proxy each app starts in place of a guarded server. It speaks MCP on stdout, so it prints nothing else.
  guard
    .command("run", { hidden: true })
    .requiredOption("--server <name>")
    .option("--vendor <name>")
    .option("--url <address>")
    .option("--field <name>")
    .option("--sse")
    .option("--bearer-env <name>")
    .option("--headers-field <name>")
    .option("--listing <id>")
    .option("--read <tools>")
    .option("--key-env <name>")
    .option("--key-header <name>")
    .option("--key-prefix <text>")
    .allowUnknownOption(true)
    .argument("[command...]")
    .action(async (command: string[], o) => {
      const code = await guardRun({ server: o.server, vendor: o.vendor, command: command?.length ? command : undefined, url: o.url, sse: !!o.sse, bearerEnv: o.bearerEnv, listing: o.listing, read: typeof o.read === "string" ? o.read.split(",").filter(Boolean) : undefined, keyEnv: o.keyEnv, keyHeader: o.keyHeader, keyPrefix: o.keyPrefix });
      process.exit(code);
    });
}
