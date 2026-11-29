# Autonomo setups

Autonomo is a marketplace of paid APIs for agents: the agent pays per call over x402, in USDG or $AUTONOMO on Robinhood Chain or USDC on Base, with no account and no API key. Agents reach it through a local MCP server, `npx -y autonomo-mcp`, and the `autonomo` skill, which uses the `autonomo-sdk` command. Nomad moves both between agents and apps, along with the rest of the agent.

Autonomo has not reviewed this guide or Nomad's handling of its setups. It follows Autonomo's agents guide, autonomo-mcp 0.1.4, autonomo-sdk 0.1.5 and its skill, read Nov 29, 2026. Autonomo's own guide to moving its setup with Nomad is at [autonomo.fun/docs/nomad](https://autonomo.fun/docs/nomad).

## What moves

- The MCP server's entry, in each destination's own format, exactly as written (a Windows `cmd /c npx -y autonomo-mcp` entry moves as it is). From Claude Code this includes a server added with the default scope, which Claude Code keeps for one folder: run Nomad from that folder. The preview names any server kept for another folder.
- The spending limits and the token to pay with, when they are written as values: `AUTONOMO_MAX_USDG_PER_CALL`, `AUTONOMO_DAILY_USDG`, `AUTONOMO_MAX_AUTONOMO_PER_CALL`, `AUTONOMO_DAILY_AUTONOMO` and `AUTONOMO_PAY_WITH`. The preview lists them, with the defaults where none are set.
- The `autonomo` skill, like any skill.
- The agent's instructions, including any rule about checking a price before paying.

## What does not move

- **The wallet key.** `AUTONOMO_WALLET_KEY` is never copied, even when it was typed straight into a settings file. The destination gets a reference to it under the same name: in Claude Code `${AUTONOMO_WALLET_KEY}`, in Codex `env_vars = ["AUTONOMO_WALLET_KEY"]`, which both read from the environment the app starts in. Set it there yourself. Until then the agent finds APIs and checks prices, but cannot pay.
- **What was spent today.** The day's spending is kept on the computer, not in the agent.

## Worth a look

- **Limits per computer.** The MCP server counts the day's spending in `~/.autonomo-mcp/spend.json`, shared by every app on that computer. On another computer the count starts again at zero, so keep the wallet's balance small.
- **Default limits.** With no limits set, the MCP server allows 0.5 dollars a call and 5 dollars a day, and 5,000 $AUTONOMO a call and 10,000 a day.
- **The skill keeps its own limits.** The `autonomo-sdk` command reads the key from your shell and has its own limits (0.5 dollars a call and 5 dollars a day unless the agent passes `--max` and `--daily`), apart from the MCP server's.
- **The skill needs network in Codex.** The skill runs `npx`, and Codex's shell has no network by default, so its first command fails and Codex asks to allow it. Approve it, or set `network_access = true` under `[sandbox_workspace_write]` in `~/.codex/config.toml`. The MCP server is not affected.
- **Windows entries.** `cmd /c` only works on Windows. On a Mac or Linux, change the command to `npx -y autonomo-mcp`.
- **Gateways.** The server pays only Autonomo's gateways at `https://autonomo.fun`. If `AUTONOMO_BASE_URL` points anywhere else, the preview warns.

## Undoing a move

`nomad backups` lists the backups, and `nomad restore <backup>` shows what it will change before it changes anything. A file Nomad created that the app has edited since (Codex saves its own settings into `config.toml`) keeps the app's changes: only what Nomad added is taken out, the Autonomo server included. Skill folders Nomad created are removed. If you moved more than once, the restore names the later backups: restore those first, newest first.

To remove Autonomo from Codex by hand instead: `codex mcp remove autonomo`, delete `~/.codex/skills/autonomo`, and delete Nomad's marked section in `~/.codex/AGENTS.md` (between the `nomad:begin` and `nomad:end` lines).

## Checked

See [STATUS](../STATUS.md) for what was tested and what was checked with the real apps.
