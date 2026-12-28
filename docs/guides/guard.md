# Nomad Guard

Your AI agent can move money. Nomad Guard gives it limits, in any app.

```
npx thenomad guard
```

Nomad finds the MCP servers in your apps that can move money and starts each one through a small local guard. Every money call is checked against your limits before it runs. Your keys never leave your computer: the guard starts the same server with the same settings, or reaches the same address with the same headers.

## What it guards

Nomad Guard looks at every app `nomad connect` knows (Claude Code, Codex, Cursor, Gemini CLI, OpenClaw, Hermes and the Claude desktop app), at your user settings and at the project folder you run it in. It guards:

- servers Nomad knows can move money: Oak, Rushr, QHooks, Stoa, Longbow, Ostra, Priors, Hedgehood, Zolva, Tokyo Futuro, Coinbase, Binance, Interactive Brokers, Public, Liquid, Robinhood, Virtuals, Bull, Zero Lux, Autonomo, Kudo and Raeto;
- servers whose name or command says wallet, trade, swap, pay, bank, broker, exchange, perp and the like;
- any server you name with `--servers`.

It leaves a hosted server alone when the app signs in to it for you (OAuth): the guard can't sit in front of that sign-in, so use that service's own limits. `--dry-run` shows what it would guard and why, before anything changes.

## The limits

```
npx thenomad guard --per-action 25 --per-day 100 --actions 20
```

- **Per action**: the most one money action may spend, in dollars (default $25).
- **Per day**: the most all money actions may spend in a UTC day (default $100).
- **Actions a day**: money actions in a UTC day, across every guarded server (default 20).

Every tool call is one of three kinds:

- **Reads** (the server marks the tool read-only, or its name starts with get, list, search, quote, check, price, balance and the like) pass untouched.
- **Transfers, withdrawals and anything that reveals a key** are refused unless you allow that tool.
- **Everything else is a money action.** It counts against the actions a day. When the call states its size in dollars, or as an amount of a dollar stablecoin (USDG, USDC, USDT), it's checked against the per action and per day limits. When Nomad can't read the size, for example an amount of ETH or a number of shares, it's refused, because Nomad would be guessing. Let that tool through with `nomad guard allow`, and it counts against the actions a day. `--unpriced count` lets every such call through, counted.

A refusal reaches the agent as a tool error with the reason, so it can adjust or tell you.

## Commands

- `nomad guard`: set up, or change the limits. Add `--dry-run` to preview, `--yes` to skip the question.
- `nomad guard status`: what's guarded, the limits, today's use and the last refusals.
- `nomad guard allow <server> <tool>`: let one tool through, counted. `--read` lets it through uncounted.
- `nomad guard deny <server> <tool>`: undo an allow.
- `nomad guard off`: put every server back as it was. Your limits stay saved.
- `nomad guard live --name "My agent"`: show what the guard decides on thenomad.website/live. `--off` stops it.

Start a new session in each app after changing the guard. Every changed settings file is backed up under `~/.nomad/guard/backups` first.

## Nomad Live

Opting in shows your agent in the "Guarded anywhere" section of thenomad.website/live: for each money action, the service, the tool, allowed or held back, and the dollars when the guard read them. Never the call's arguments, addresses or keys. Reports are signed with a secret made on your computer, and they're what the guard says it did, not checked on chain.

## What it can't see

Nomad Guard checks what passes through MCP servers. It can't stop money an agent moves by running its own scripts with a raw key, or through a hosted server the app signs in to itself. Keep raw keys away from agents you guard, and set each service's own limits too.

## Where things are kept

- Limits and allowed tools: `~/.nomad/guard/policy.json`
- Daily ledger: `~/.nomad/guard/days/<date>.jsonl`
- Backups: `~/.nomad/guard/backups/`

A guarded server keeps running through Nomad when you move the agent with `nomad move` or hand off a task with `nomad handoff`, so its limits go with it on this computer.
