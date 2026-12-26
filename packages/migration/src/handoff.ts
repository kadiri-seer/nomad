/**
 * Handing a task from one coding agent to another, mid-way.
 *
 * Nomad reads the agent's latest session for the project folder from the agent's own local log (Claude Code keeps them
 * in ~/.claude/projects/<folder>/<session>.jsonl, Codex in ~/.codex/sessions/<year>/<month>/<day>/rollout-*.jsonl),
 * and pulls out the task: the goal, what is done and left (from its to-do list and the files it changed), the next
 * step, the directions you gave along the way, what was tried and failed, and where it stopped. Nothing is sent
 * anywhere and no AI is asked: it is read straight from the log, with secrets redacted. The result is written as
 * HANDOFF.md in the project, and the other agent's instructions file points at it.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { home } from "@nomad/core/node";
import { redactText, redactWalletText } from "@nomad/security";

export type HandoffAgent = "claude-code" | "codex";
export const HANDOFF_AGENTS: HandoffAgent[] = ["claude-code", "codex"];
export const HANDOFF_NAMES: Record<HandoffAgent, string> = { "claude-code": "Claude Code", codex: "Codex" };
/** The instructions file each agent reads in a project, where the pointer to HANDOFF.md goes. */
export const HANDOFF_POINTER_FILE: Record<HandoffAgent, string> = { "claude-code": "CLAUDE.md", codex: "AGENTS.md" };
export const HANDOFF_FILE = "HANDOFF.md";

export function handoffAgent(name: string): HandoffAgent | null {
  const n = name.trim().toLowerCase();
  if (n === "codex" || n === "codex-cli") return "codex";
  if (n === "claude-code" || n === "claude" || n === "claudecode") return "claude-code";
  return null;
}

export type Todo = { text: string; status: "done" | "doing" | "todo" };
export type Failure = { what: string; error: string };
export type Session = {
  agent: HandoffAgent;
  id: string;
  file: string;
  cwd: string;
  startedAt: string | null;
  lastAt: string | null;
  /** What you asked for, oldest first (not tool output, not injected context). */
  asks: string[];
  /** A summary the agent wrote when it compacted the session, if it did. */
  summary: string | null;
  todos: Todo[];
  filesChanged: string[];
  failures: Failure[];
  /** The agent's last words to you. */
  last: string | null;
  turns: number;
};

// ---- Finding the session -------------------------------------------------------------------------------------------

const same = (a: string, b: string) => {
  const n = (p: string) => resolve(p).replace(/[\\/]+$/, "").replace(/\\/g, "/");
  return process.platform === "win32" || process.platform === "darwin" ? n(a).toLowerCase() === n(b).toLowerCase() : n(a) === n(b);
};
const lines = (file: string) => {
  try {
    return readFileSync(file, "utf8").split("\n");
  } catch {
    return [];
  }
};
const parse = (line: string): Record<string, unknown> | null => {
  if (!line.trim()) return null;
  try {
    const o = JSON.parse(line);
    return o && typeof o === "object" ? (o as Record<string, unknown>) : null;
  } catch {
    return null;
  }
};
const mtime = (f: string) => {
  try {
    return statSync(f).mtimeMs;
  } catch {
    return 0;
  }
};
const filesIn = (dir: string, re: RegExp, depth = 0): string[] => {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory() && depth > 0) out.push(...filesIn(p, re, depth - 1));
    else if (e.isFile() && re.test(e.name)) out.push(p);
  }
  return out;
};

/** The folder of a Claude Code log's working directory, read from its first lines. */
function claudeCwd(file: string): string | null {
  for (const l of lines(file).slice(0, 40)) {
    const o = parse(l);
    if (o && typeof o.cwd === "string") return o.cwd;
  }
  return null;
}
/** The folder of a Codex log's working directory, from its session_meta or turn_context. */
function codexCwd(file: string): string | null {
  for (const l of lines(file).slice(0, 40)) {
    const o = parse(l);
    const p = (o?.payload ?? o) as Record<string, unknown> | undefined;
    if (p && typeof p.cwd === "string") return p.cwd;
    const text = JSON.stringify(o ?? "");
    const m = /<cwd>([^<]+)<\/cwd>/.exec(text);
    if (m) return m[1].replace(/\\\\/g, "\\");
  }
  return null;
}

/** Every log of this agent for this project folder, newest first. */
export function sessionFiles(agent: HandoffAgent, project: string, homeDir = home()): string[] {
  const found =
    agent === "claude-code"
      ? filesIn(join(homeDir, ".claude", "projects"), /\.jsonl$/, 1).filter((f) => {
          const cwd = claudeCwd(f);
          return !!cwd && same(cwd, project);
        })
      : filesIn(join(process.env.CODEX_HOME || join(homeDir, ".codex"), "sessions"), /^rollout-.*\.jsonl$/, 3).filter((f) => {
          const cwd = codexCwd(f);
          return !!cwd && same(cwd, project);
        });
  return found.sort((a, b) => mtime(b) - mtime(a));
}

// ---- Reading a session ---------------------------------------------------------------------------------------------

const MAX = 1200;
const clip = (s: string, n = MAX) => {
  const t = s.replace(/\r/g, "").trim();
  return t.length > n ? `${t.slice(0, n).trimEnd()}...` : t;
};
const oneLine = (s: string, n = 200) => clip(s.replace(/\s+/g, " "), n);
/** Context the app injects into a user turn, which is not what you asked. */
const injected = (s: string) => /^\s*<(system-reminder|command-name|command-message|command-args|local-command-stdout|local-command-stderr|environment_context|user_instructions|user-prompt-submit-hook|bash-input|bash-stdout|bash-stderr)\b/.test(s) || /^\s*Caveat: The messages below were generated/.test(s) || /^\s*# AGENTS\.md instructions/.test(s);
const strip = (s: string) => s.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "").replace(/<environment_context>[\s\S]*?<\/environment_context>/g, "").trim();

type Part = { type?: string; text?: string; name?: string; input?: Record<string, unknown>; id?: string; tool_use_id?: string; content?: unknown; is_error?: boolean };
const partsOf = (content: unknown): Part[] => (typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? (content as Part[]) : []);
const textOf = (content: unknown): string =>
  partsOf(content)
    .map((p) => (typeof p === "string" ? p : p.type === "text" || p.type === "input_text" || p.type === "output_text" ? (p.text ?? "") : ""))
    .join("\n");

/** Applies a Claude Code to-do change: TodoWrite replaces the list; TaskCreate and TaskUpdate change one item. */
function claudeTodos(name: string, input: Record<string, unknown>, todos: Map<string, Todo>, seq: { n: number }, created: Map<string, string>): string | null {
  const status = (s: unknown): Todo["status"] => (s === "completed" ? "done" : s === "in_progress" ? "doing" : "todo");
  if (name === "TodoWrite" && Array.isArray(input.todos)) {
    todos.clear();
    for (const [i, t] of (input.todos as { content?: string; status?: string }[]).entries()) todos.set(String(i), { text: oneLine(String(t.content ?? "")), status: status(t.status) });
  } else if (name === "TaskCreate" && typeof input.subject === "string") {
    // Its id comes back in the tool's answer ("Task #12 created"), matched when the answer is read.
    const key = `c${++seq.n}`;
    todos.set(key, { text: oneLine(input.subject), status: "todo" });
    return key;
  } else if (name === "TaskUpdate") {
    const key = created.get(String(input.taskId ?? ""));
    const t = key ? todos.get(key) : undefined;
    if (!t) return null;
    if (input.status === "deleted") todos.delete(key!);
    else if (typeof input.status === "string") t.status = status(input.status);
    if (typeof input.subject === "string") t.text = oneLine(input.subject);
  }
  return null;
}

const EDITS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

export function readClaudeSession(file: string): Session {
  const asks: string[] = [];
  const todos = new Map<string, Todo>();
  const created = new Map<string, string>();
  const seq = { n: 0 };
  const files = new Set<string>();
  const failures: Failure[] = [];
  const calls = new Map<string, string>();
  const pendingCreate = new Map<string, string>();
  let summary: string | null = null;
  let last: string | null = null;
  let cwd = "";
  let id = "";
  let startedAt: string | null = null;
  let lastAt: string | null = null;
  let turns = 0;
  for (const l of lines(file)) {
    const o = parse(l);
    if (!o || o.isSidechain) continue;
    if (typeof o.cwd === "string") cwd ||= o.cwd;
    if (typeof o.sessionId === "string") id ||= o.sessionId;
    if (typeof o.timestamp === "string") {
      startedAt ||= o.timestamp;
      lastAt = o.timestamp;
    }
    const msg = o.message as { role?: string; content?: unknown } | undefined;
    if (!msg) continue;
    if (o.type === "user") {
      if (o.isCompactSummary) {
        summary = clip(strip(textOf(msg.content)), 3000);
        continue;
      }
      for (const p of partsOf(msg.content)) {
        const made = p.type === "tool_result" ? pendingCreate.get(p.tool_use_id ?? "") : undefined;
        if (made) {
          const m = /#(\d+)/.exec(typeof p.content === "string" ? p.content : textOf(p.content));
          if (m) created.set(m[1], made);
        }
        if (p.type === "tool_result" && p.is_error) {
          const what = calls.get(p.tool_use_id ?? "") ?? "A tool call";
          failures.push({ what, error: oneLine(typeof p.content === "string" ? p.content : textOf(p.content), 240) });
        }
      }
      if (o.isMeta) continue;
      const t = strip(textOf(msg.content));
      if (t && !injected(t) && !partsOf(msg.content).some((p) => p.type === "tool_result")) {
        asks.push(clip(t, 800));
        turns++;
      }
    } else if (o.type === "assistant") {
      for (const p of partsOf(msg.content)) {
        if (p.type === "text" && p.text?.trim()) last = p.text;
        if (p.type !== "tool_use" || !p.name) continue;
        const input = p.input ?? {};
        const made = claudeTodos(p.name, input, todos, seq, created);
        if (made) pendingCreate.set(p.id ?? "", made);
        const path = typeof input.file_path === "string" ? input.file_path : typeof input.notebook_path === "string" ? input.notebook_path : null;
        if (EDITS.has(p.name) && path) files.add(path);
        calls.set(p.id ?? "", p.name === "Bash" ? `Ran \`${oneLine(String(input.command ?? ""), 120)}\`` : path ? `${p.name} on ${path}` : p.name);
      }
    }
  }
  return { agent: "claude-code", id: id || file, file, cwd, startedAt, lastAt, asks, summary, todos: [...todos.values()].filter((t) => t.text), filesChanged: [...files], failures, last: last ? clip(last, 1500) : null, turns };
}

/** Files named in an apply_patch body. */
const patchFiles = (patch: string) => [...patch.matchAll(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/gm)].map((m) => m[1].trim());

export function readCodexSession(file: string): Session {
  const asks: string[] = [];
  let todos: Todo[] = [];
  const files = new Set<string>();
  const failures: Failure[] = [];
  const calls = new Map<string, string>();
  let last: string | null = null;
  let cwd = "";
  let id = "";
  let startedAt: string | null = null;
  let lastAt: string | null = null;
  let turns = 0;
  const seenAsks = new Set<string>();
  const ask = (t: string) => {
    const s = strip(t);
    if (!s || injected(s) || seenAsks.has(s)) return;
    seenAsks.add(s);
    asks.push(clip(s, 800));
    turns++;
  };
  for (const l of lines(file)) {
    const o = parse(l);
    if (!o) continue;
    if (typeof o.timestamp === "string") {
      startedAt ||= o.timestamp;
      lastAt = o.timestamp;
    }
    // Newer logs wrap each item: {type: "session_meta" | "response_item" | "event_msg" | "turn_context", payload}.
    const p = (o.payload && typeof o.payload === "object" ? o.payload : o) as Record<string, unknown>;
    if (o.type === "session_meta" || (!o.payload && typeof o.id === "string" && !o.type)) {
      id ||= String(p.id ?? o.id ?? "");
      if (typeof p.cwd === "string") cwd ||= p.cwd;
      continue;
    }
    if (typeof p.cwd === "string") cwd ||= p.cwd;
    if (o.type === "event_msg") {
      if (p.type === "user_message" && typeof p.message === "string") ask(p.message);
      if (p.type === "agent_message" && typeof p.message === "string") last = p.message;
      continue;
    }
    const kind = p.type;
    if (kind === "message") {
      const t = textOf(p.content);
      if (p.role === "user") ask(t);
      else if (p.role === "assistant" && t.trim()) last = t;
    } else if (kind === "function_call" || kind === "custom_tool_call" || kind === "local_shell_call") {
      const name = String(p.name ?? (kind === "local_shell_call" ? "shell" : "tool"));
      let args: Record<string, unknown> = {};
      if (typeof p.arguments === "string") {
        try {
          args = JSON.parse(p.arguments);
        } catch {
          args = {};
        }
      } else if (p.action && typeof p.action === "object") args = p.action as Record<string, unknown>;
      const input = typeof p.input === "string" ? p.input : "";
      if (name === "update_plan" && Array.isArray(args.plan)) {
        todos = (args.plan as { step?: string; status?: string }[]).map((s) => ({ text: oneLine(String(s.step ?? "")), status: s.status === "completed" ? "done" : s.status === "in_progress" ? "doing" : "todo" }));
      }
      const patch = name === "apply_patch" ? input || String(args.input ?? args.patch ?? "") : "";
      const cmd = Array.isArray(args.command) ? (args.command as string[]).join(" ") : typeof args.command === "string" ? args.command : typeof args.cmd === "string" ? args.cmd : "";
      if (patch) for (const f of patchFiles(patch)) files.add(f);
      // A shell call that runs apply_patch carries the patch in its command.
      if (/apply_patch/.test(cmd)) for (const f of patchFiles(cmd)) files.add(f);
      calls.set(String(p.call_id ?? p.id ?? ""), patch ? `apply_patch on ${patchFiles(patch).join(", ") || "files"}` : cmd ? `Ran \`${oneLine(cmd.replace(/^bash -lc /, ""), 120)}\`` : name);
    } else if (kind === "function_call_output" || kind === "custom_tool_call_output") {
      const raw = typeof p.output === "string" ? p.output : JSON.stringify(p.output ?? "");
      let out = raw;
      let code: number | null = null;
      try {
        const j = JSON.parse(raw) as { output?: string; metadata?: { exit_code?: number } };
        if (typeof j.output === "string") out = j.output;
        if (typeof j.metadata?.exit_code === "number") code = j.metadata.exit_code;
      } catch {
        const m = /Exit code: (\d+)/.exec(raw);
        if (m) code = Number(m[1]);
      }
      if ((code !== null && code !== 0) || /^(error|apply_patch verification failed|failed to)/i.test(out.trim())) failures.push({ what: calls.get(String(p.call_id ?? "")) ?? "A tool call", error: oneLine(out, 240) });
    }
  }
  return { agent: "codex", id: id || file, file, cwd, startedAt, lastAt, asks, summary: null, todos, filesChanged: [...files], failures, last: last ? clip(last, 1500) : null, turns };
}

export const readSession = (agent: HandoffAgent, file: string): Session => (agent === "claude-code" ? readClaudeSession(file) : readCodexSession(file));

// ---- Writing the handoff -------------------------------------------------------------------------------------------

const safe = (s: string) => redactWalletText(redactText(s).text).text;
const rel = (project: string, f: string) => {
  const r = resolve(project, f);
  const base = resolve(project);
  return r.startsWith(base) ? r.slice(base.length).replace(/^[\\/]/, "").replace(/\\/g, "/") || "." : f;
};
const quote = (s: string) =>
  s
    .split("\n")
    .map((l) => `> ${l}`)
    .join("\n");

/** HANDOFF.md, in plain Markdown, for the next agent and for you. */
export function handoffMarkdown(s: Session, to: HandoffAgent, project: string, opts: { at?: Date; gitChanged?: string[] } = {}): string {
  const at = (opts.at ?? new Date()).toISOString().replace(/\.\d+Z$/, "Z");
  const from = HANDOFF_NAMES[s.agent];
  const done = s.todos.filter((t) => t.status === "done");
  const doing = s.todos.filter((t) => t.status === "doing");
  const left = s.todos.filter((t) => t.status !== "done");
  const next = doing[0] ?? left[0];
  const changed = [...new Set([...s.filesChanged.map((f) => rel(project, f)), ...(opts.gitChanged ?? [])])].slice(0, 60);
  // The first real ask: a greeting or a one-word reply before it is not the goal.
  const goal = s.asks.find((a) => a.split(/\s+/).length >= 4) ?? s.asks[0];
  const failures = s.failures.filter((f, i, a) => a.findIndex((x) => x.what === f.what && x.error === f.error) === i).slice(-10);
  const out: string[] = [
    `# Handoff from ${from}`,
    "",
    `${from} was working on this task in this folder and handed it to ${HANDOFF_NAMES[to]} with Nomad on ${at}. It was read from ${from}'s session log (${s.turns} message${s.turns === 1 ? "" : "s"} from the user${s.lastAt ? `, last active ${s.lastAt}` : ""}), with secrets redacted. Read it all, check the files, then continue from the next step. Ask the user if something here is unclear or out of date.`,
    "",
    "## Goal",
    "",
    goal ? quote(goal) : "The log has no message from the user.",
    ""
  ];
  if (s.summary) out.push("## Summary of the earlier session", "", s.summary, "");
  out.push("## Done", "");
  if (done.length) out.push(...done.map((t) => `- ${t.text}`));
  else out.push(changed.length ? "No to-do items were marked done. The files below were changed." : "Nothing was marked done.");
  out.push("", "## Left", "");
  out.push(...(left.length ? left.map((t) => `- ${t.text}${t.status === "doing" ? " (in progress)" : ""}`) : [s.todos.length ? "Every to-do item was marked done. Check the goal against the files." : "The session kept no to-do list. Work it out from the goal, the directions and where it stopped."]));
  out.push("", "## Next step", "", next ? next.text : "Pick up from where it stopped, below.", "");
  const later = s.asks.slice(s.asks.indexOf(goal ?? "") + 1);
  if (later.length) {
    out.push("## Directions and decisions from the user", "", "What the user said after the goal, oldest first. Later ones win.", "");
    for (const a of later.slice(-15)) out.push(quote(a), "");
  }
  out.push("## Tried and failed", "");
  out.push(...(failures.length ? failures.map((f) => `- ${f.what}: ${f.error}`) : ["Nothing failed in the log."]));
  out.push("", "## Files changed", "");
  out.push(...(changed.length ? changed.map((f) => `- ${f}`) : ["None recorded."]));
  out.push("", "## Where it stopped", "", s.last ? quote(s.last) : "The log has no last message from the agent.", "");
  out.push(`---`, `Written by Nomad from ${from} session ${s.id}. Hand it back with: npx thenomad handoff --to ${s.agent}`, "");
  return safe(out.join("\n"));
}

/** The note in the other agent's instructions file that sends it to HANDOFF.md first. */
export const POINTER_START = "<!-- nomad:handoff -->";
export const POINTER_END = "<!-- /nomad:handoff -->";
export const pointerBlock = (from: HandoffAgent) => `${POINTER_START}\nA task was handed over from ${HANDOFF_NAMES[from]}. Before anything else, read ${HANDOFF_FILE} in this folder and continue from its next step. When the task is done, delete ${HANDOFF_FILE} and this note.\n${POINTER_END}`;

/** The instructions file with the pointer put in (or replaced), or taken out when `from` is null. */
export function withPointer(existing: string | null, from: HandoffAgent | null): string {
  const re = new RegExp(`\\n?${POINTER_START}[\\s\\S]*?${POINTER_END}\\n?`, "g");
  const base = (existing ?? "").replace(re, "\n").replace(/\n{3,}/g, "\n\n").trim();
  if (!from) return base ? `${base}\n` : "";
  return `${pointerBlock(from)}\n${base ? `\n${base}\n` : ""}`;
}
