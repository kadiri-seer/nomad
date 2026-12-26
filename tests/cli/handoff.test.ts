import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { handoffMarkdown, readClaudeSession, readCodexSession, sessionFiles, withPointer, POINTER_START } from "@nomad/migration";
import { setup, type Env } from "../helpers";

const CLI = resolve(__dirname, "../../apps/cli/src/index.ts");
const TSX_CLI = resolve(__dirname, "../../node_modules/tsx/dist/cli.mjs");
const TOKEN = `ghp_${"a1B2c3D4e5".repeat(4)}`;

let env: Env;
let project: string;
beforeEach(() => {
  env = setup();
  project = join(env.home, "work", "shop");
  mkdirSync(project, { recursive: true });
});
afterEach(() => env.cleanup());

const jsonl = (rows: unknown[]) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";

/** A Claude Code session log, in the shape Claude Code writes to ~/.claude/projects/<folder>/<session>.jsonl. */
function claudeLog(cwd: string) {
  const base = { cwd, sessionId: "cc-1", version: "2.0.30", userType: "external", isSidechain: false };
  let n = 0;
  const at = () => `2026-12-26T10:${String(n++).padStart(2, "0")}:00.000Z`;
  const user = (content: unknown, extra: Record<string, unknown> = {}) => ({ ...base, type: "user", uuid: `u${n}`, timestamp: at(), message: { role: "user", content }, ...extra });
  const assistant = (content: unknown[]) => ({ ...base, type: "assistant", uuid: `a${n}`, timestamp: at(), message: { role: "assistant", model: "claude", content } });
  return jsonl([
    { type: "summary", summary: "Rate limiting", leafUuid: "x" },
    user("<command-name>/clear</command-name>", { isMeta: true }),
    user("Add rate limiting to the login route, 5 tries a minute per IP."),
    user("<system-reminder>Some context the app adds.</system-reminder>"),
    assistant([
      { type: "text", text: "I'll plan it first." },
      { type: "tool_use", id: "t1", name: "TodoWrite", input: { todos: [{ content: "Add the limiter middleware", status: "completed", activeForm: "Adding" }, { content: "Wire it into /login", status: "in_progress", activeForm: "Wiring" }, { content: "Write tests", status: "pending", activeForm: "Writing" }] } }
    ]),
    user([{ type: "tool_result", tool_use_id: "t1", content: "Todos updated" }]),
    assistant([{ type: "tool_use", id: "t2", name: "Edit", input: { file_path: join(cwd, "src/limiter.ts"), old_string: "a", new_string: "b" } }]),
    user([{ type: "tool_result", tool_use_id: "t2", content: "ok" }]),
    assistant([{ type: "tool_use", id: "t3", name: "Bash", input: { command: "npm test" } }]),
    user([{ type: "tool_result", tool_use_id: "t3", is_error: true, content: `Error: Redis connection refused (token ${TOKEN})` }]),
    user("Use Redis for the counts, not memory."),
    assistant([{ type: "tool_use", id: "t4", name: "TaskCreate", input: { subject: "Add a Redis mock for tests", description: "so tests run offline" } }]),
    user([{ type: "tool_result", tool_use_id: "t4", content: "Task #7 created successfully: Add a Redis mock for tests" }]),
    assistant([{ type: "tool_use", id: "t5", name: "TaskUpdate", input: { taskId: "7", status: "in_progress" } }]),
    user([{ type: "tool_result", tool_use_id: "t5", content: "Updated task #7 status" }]),
    assistant([{ type: "text", text: "The limiter works; tests need the Redis mock next. Claude usage limit reached." }])
  ]);
}

/** A Codex session log, in the shape Codex writes to ~/.codex/sessions/<y>/<m>/<d>/rollout-*.jsonl. */
function codexLog(cwd: string) {
  const ts = "2026-12-26T12:00:00.000Z";
  const item = (payload: unknown) => ({ timestamp: ts, type: "response_item", payload });
  return jsonl([
    { timestamp: ts, type: "session_meta", payload: { id: "cx-1", timestamp: ts, cwd, originator: "codex_cli_rs", cli_version: "0.50.0" } },
    item({ type: "message", role: "user", content: [{ type: "input_text", text: "<user_instructions>\nUse pnpm.\n</user_instructions>" }] }),
    item({ type: "message", role: "user", content: [{ type: "input_text", text: `<environment_context>\n  <cwd>${cwd}</cwd>\n</environment_context>` }] }),
    { timestamp: ts, type: "event_msg", payload: { type: "user_message", message: "Continue the handoff: finish the Redis mock.", images: [] } },
    item({ type: "message", role: "user", content: [{ type: "input_text", text: "Continue the handoff: finish the Redis mock." }] }),
    item({ type: "function_call", name: "update_plan", arguments: JSON.stringify({ plan: [{ step: "Add a Redis mock", status: "completed" }, { step: "Make npm test pass", status: "in_progress" }] }), call_id: "c1" }),
    item({ type: "custom_tool_call", name: "apply_patch", input: "*** Begin Patch\n*** Add File: test/redis-mock.ts\n+export {}\n*** End Patch", call_id: "c2" }),
    item({ type: "function_call", name: "shell", arguments: JSON.stringify({ command: ["bash", "-lc", "npm test"] }), call_id: "c3" }),
    item({ type: "function_call_output", call_id: "c3", output: JSON.stringify({ output: "1 failing: limiter resets too early", metadata: { exit_code: 1 } }) }),
    { timestamp: ts, type: "event_msg", payload: { type: "agent_message", message: "The mock is in. One test fails: the limiter resets too early." } }
  ]);
}

function writeClaude(cwd = project) {
  const dir = join(env.home, ".claude", "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "cc-1.jsonl"), claudeLog(cwd));
  return join(dir, "cc-1.jsonl");
}
function writeCodex(cwd = project) {
  const dir = join(env.home, ".codex", "sessions", "2026", "12", "26");
  mkdirSync(dir, { recursive: true });
  const f = join(dir, "rollout-2026-12-26T12-00-00-cx-1.jsonl");
  writeFileSync(f, codexLog(cwd));
  const later = new Date(Date.now() + 60_000);
  utimesSync(f, later, later);
  return f;
}
function nomad(...args: string[]) {
  const r = spawnSync(process.execPath, [TSX_CLI, CLI, "--json", ...args], { cwd: project, env: { ...process.env, NOMAD_FAKE_HOME: env.home, NOMAD_HOME: env.nomadHome, CODEX_HOME: "" }, encoding: "utf8", timeout: 60000 });
  let json: any = null;
  try {
    json = JSON.parse(r.stdout);
  } catch {
    /* not json */
  }
  return { code: r.status, json, stdout: r.stdout, stderr: r.stderr };
}

describe("reading sessions", () => {
  it("reads a Claude Code session: goal, to-dos, edits, failures, directions, and where it stopped", () => {
    const s = readClaudeSession(writeClaude());
    expect(s.cwd).toBe(project);
    expect(s.asks).toEqual(["Add rate limiting to the login route, 5 tries a minute per IP.", "Use Redis for the counts, not memory."]);
    expect(s.todos).toEqual([
      { text: "Add the limiter middleware", status: "done" },
      { text: "Wire it into /login", status: "doing" },
      { text: "Write tests", status: "todo" },
      { text: "Add a Redis mock for tests", status: "doing" }
    ]);
    expect(s.filesChanged).toEqual([join(project, "src/limiter.ts")]);
    expect(s.failures).toEqual([{ what: "Ran `npm test`", error: expect.stringContaining("Redis connection refused") }]);
    expect(s.last).toMatch(/Redis mock next/);
  });

  it("reads a Codex session, leaving out the context Codex adds", () => {
    const s = readCodexSession(writeCodex());
    expect(s.cwd).toBe(project);
    expect(s.asks).toEqual(["Continue the handoff: finish the Redis mock."]);
    expect(s.todos).toEqual([
      { text: "Add a Redis mock", status: "done" },
      { text: "Make npm test pass", status: "doing" }
    ]);
    expect(s.filesChanged).toEqual(["test/redis-mock.ts"]);
    expect(s.failures).toEqual([{ what: "Ran `npm test`", error: "1 failing: limiter resets too early" }]);
    expect(s.last).toMatch(/resets too early/);
  });

  it("finds only the sessions for this folder", () => {
    writeClaude();
    writeClaude(join(env.home, "work", "other"));
    expect(sessionFiles("claude-code", project, env.home)).toHaveLength(1);
    expect(sessionFiles("codex", project, env.home)).toHaveLength(0);
  });

  it("writes the handoff with secrets redacted", () => {
    const md = handoffMarkdown(readClaudeSession(writeClaude()), "codex", project, { at: new Date("2026-12-26T11:00:00Z") });
    expect(md).toContain("# Handoff from Claude Code");
    expect(md).toContain("## Goal\n\n> Add rate limiting to the login route");
    expect(md).toContain("## Next step\n\nWire it into /login");
    expect(md).toContain("- Write tests\n");
    expect(md).toContain("> Use Redis for the counts, not memory.");
    expect(md).toContain("- src/limiter.ts");
    expect(md).not.toContain(TOKEN);
    expect(md).toContain("[REDACTED:github-token]");
  });

  it("puts the pointer in once, replaces it, and takes it out", () => {
    const once = withPointer("# Project\n\nUse pnpm.\n", "claude-code");
    expect(once.startsWith(POINTER_START)).toBe(true);
    expect(withPointer(once, "codex").match(/nomad:handoff -->/g)).toHaveLength(2);
    expect(withPointer(once, null)).toBe("# Project\n\nUse pnpm.\n");
  });
});

describe("nomad handoff", () => {
  it("hands a Claude Code task to Codex with its setup, and back again", () => {
    writeFileSync(join(project, "CLAUDE.md"), "# Shop\n\nUse pnpm and TypeScript strict mode.\n");
    writeClaude();

    const dry = nomad("handoff", "--to", "codex", "--dry-run");
    expect(dry.code, dry.stdout.slice(0, 2000) + dry.stderr).toBe(0);
    expect(dry.json.handoff).toContain("Wire it into /login");
    expect(existsSync(join(project, "HANDOFF.md"))).toBe(false);

    const go = nomad("handoff", "--to", "codex", "--yes");
    expect(go.code, go.stderr + go.stdout).toBe(0);
    if (!go.json) throw new Error(`stdout: ${go.stdout.slice(0, 3000)}\nstderr: ${go.stderr.slice(0, 1000)}`);
    expect(go.json.setup).toBe("moved");
    expect(readFileSync(join(project, "HANDOFF.md"), "utf8")).toContain("# Handoff from Claude Code");
    const agents = readFileSync(join(project, "AGENTS.md"), "utf8");
    expect(agents.startsWith(POINTER_START)).toBe(true);
    expect(agents).toContain("Use pnpm and TypeScript strict mode.");

    // Back to Claude Code once Codex worked on it: Codex's note leaves, and is not copied into CLAUDE.md.
    writeCodex();
    const back = nomad("handoff", "--to", "claude-code", "--yes");
    expect(back.code, back.stderr + back.stdout).toBe(0);
    expect(readFileSync(join(project, "HANDOFF.md"), "utf8")).toContain("# Handoff from Codex");
    expect(readFileSync(join(project, "AGENTS.md"), "utf8")).not.toContain(POINTER_START);
    const claude = readFileSync(join(project, "CLAUDE.md"), "utf8");
    expect(claude.startsWith(POINTER_START)).toBe(true);
    expect(claude.match(/A task was handed over/g)).toHaveLength(1);
  });

  it("says so when there is no session for the folder", () => {
    const r = nomad("handoff", "--to", "codex");
    expect(r.code).not.toBe(0);
    expect(r.json.error).toMatch(/No Claude Code session was found/);
  });

  it("never replaces a HANDOFF.md Nomad did not write", () => {
    writeClaude();
    writeFileSync(join(project, "HANDOFF.md"), "my notes");
    const r = nomad("handoff", "--to", "codex", "--yes", "--no-setup");
    expect(r.json.error).toMatch(/Nomad did not write it/);
    expect(readFileSync(join(project, "HANDOFF.md"), "utf8")).toBe("my notes");
  });
});
