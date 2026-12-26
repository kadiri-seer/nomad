# Handing off a task mid-way

Your coding agent hits its usage limit halfway through a job. The files are there, but the next agent has no idea what you were doing. `nomad handoff` hands the task over for you.

```
npx thenomad handoff --to codex
```

Run it in the project folder. Then open the other agent in the same folder and tell it to continue. When your limit resets, hand it back:

```
npx thenomad handoff --to claude-code
```

## What it brings across

Nomad reads the agent's latest session for this folder from the agent's own local log:

- Claude Code: `~/.claude/projects/<folder>/<session>.jsonl`
- Codex: `~/.codex/sessions/<year>/<month>/<day>/rollout-*.jsonl` (or under `CODEX_HOME`)

and writes `HANDOFF.md` in the project with:

- **Goal**: your first real request in the session.
- **Done** and **Left**: from the agent's to-do list (Claude Code's to-dos and tasks, Codex's plan).
- **Next step**: the item in progress, or the first one left.
- **Directions and decisions from the user**: what you said after the goal, oldest first.
- **Tried and failed**: commands and edits that errored.
- **Files changed**: from the log and from `git status`.
- **Where it stopped**: the agent's last message.
- **Summary of the earlier session**, when Claude Code compacted it.

A short note at the top of the other agent's instructions file (`AGENTS.md` for Codex, `CLAUDE.md` for Claude Code) tells it to read `HANDOFF.md` first. Handing it back moves the note, so only one agent has it.

The setup moves too, the same way `nomad move` does: the project's instructions, skills, memory and tools, with a summary, a backup and the usual approvals. Keys are never copied.

## Options

- `--dry-run`: show the handoff, write nothing.
- `--no-setup`: hand over only the task.
- `--from <agent>`: the agent that was working (by default, the other one with the newest session here).
- `--project <dir>`: the project folder (by default, this folder).
- `--session <file>`: read a particular log.
- `--force`: replace a `HANDOFF.md` that Nomad did not write. Without it, Nomad never overwrites yours.
- `-y, --yes`: apply without asking.

## What to know

- Nothing is sent anywhere, and no AI is asked. The handoff is read straight from the log, so it is as good as the session's to-do list and messages. A session without a to-do list gets the goal, your directions, the failures, the files and where it stopped.
- Secrets in the log (API keys, tokens, wallet keys) are redacted before anything is written.
- `HANDOFF.md` is a normal file in your project. Delete it, and the note, when the task is done, and keep it out of commits if you don't want it there.
- Works between Claude Code and Codex for now.
