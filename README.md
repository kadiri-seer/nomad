# Nomad

Nomad moves AI agents between platforms without losing who they are. It reads an agent's identity, instructions, memory, skills, tools, routines and permissions into one portable format, shows exactly what will transfer before touching a file, writes the destination as a transaction with a backup, verifies the result and keeps a receipt.

It runs entirely on your machine. There is no account and nothing is uploaded.

Website: [nomad-iota-six.vercel.app](https://nomad-iota-six.vercel.app) · X: [@thenomadlabs](https://x.com/thenomadlabs)

```
nomad                                guided: pick an agent, pick where it goes, confirm once
nomad move openclaw claude-code      the same in one line
nomad move openclaw ./kestrel.nomad  save to a file you can share or keep
nomad move ./kestrel.nomad codex     open it somewhere else
nomad restore <backup-id>            undo
```

Every move shows a short summary first (`--details` for every file and diff, `--dry-run` to stop there) and asks one question. A backup is taken before anything is written.

### Your Nomad

One home for all your agents, reachable from inside the app you are in. `nomad connect` adds Nomad to Claude Code, Codex, OpenClaw, Hermes, Gemini CLI, Cursor and the Claude desktop app, with a preview first. Then ask the app "Nomad, show my agents" and pick one: borrow it for this chat (nothing is written), bring it in for good (the usual preview and approval), and send back what it learned, as a new version in the home, ready for its other copies.

```
nomad connect                        add Nomad to your apps (nomad connect --remove takes it out)
nomad home                           every agent, where it lives, and copies that are behind
nomad home borrow kestrel            the agent as text for any chat, including on the web
nomad home send-back kestrel --from claude-code:~/project   save what it learned there
```

See [docs/guides/your-nomad.md](docs/guides/your-nomad.md). To set up Nomad's MCP server, see [docs/guides/mcp-setup.md](docs/guides/mcp-setup.md).

## What it supports

| Platform | Support | Notes |
| --- | --- | --- |
| OpenClaw | Partial | Workspaces (AGENTS.md, SOUL.md, IDENTITY.md, USER.md, MEMORY.md, memory/), skills, cron jobs, per agent model and tool deny lists, and MCP servers under `mcp.servers` (secret values are set with `openclaw config set`). |
| Claude Code | Partial | CLAUDE.md, subagents, skills, slash commands, settings.json permissions and model, MCP servers (user and project). No scheduler. |
| Codex CLI | Partial | AGENTS.md, config.toml (model, approval policy, sandbox, network, MCP), skills, custom prompts. One agent per home. |
| Hermes Agent | Partial | SOUL.md, MEMORY.md and USER.md entries, skills, config.yaml (model, MCP, command allowlist), cron jobs, profiles. |
| Agent folder | Full | Unpacked `.nomad` (lossless) or any folder of Markdown agent files. |
| ElizaOS | Partial (in progress) | JSON character files: bio, system, style, knowledge, plugins by name, MCP servers under `settings.mcp`. Secrets are never read. ElizaOS adapter: in progress, nothing is labelled supported until it ships and has been tested. |
| Cursor, Windsurf, Cline, Roo Code, Continue, OpenCode, Goose, Aider, Gemini CLI | Partial | Rules files and MCP configuration where the platform has one. Routines, model choice and permissions stay in the application. |
| ChatGPT, Claude, Gemini, Grok, Perplexity, CrewAI, LangGraph, LangChain, AutoGen, Semantic Kernel, PydanticAI, Agno, Mastra, Dify, Flowise, n8n, Letta | Guided | Nomad writes a setup kit (text sized for each field, starter code, memory items, steps). Nothing is sent to those services. |

`nomad adapters --platform <id>` prints the per category capability matrix. Nothing is labelled full unless it is.

We are exploring Priors setups: moving the Priors MCP servers and Hermes plugin settings between agents, with keys and limits shown as things you set again. Priors is a credit service for agents on Robinhood Chain. See [docs/guides/priors-setups.md](docs/guides/priors-setups.md). Wallet keys, key files and wallet state are never read or copied ([security model](docs/security/model.md)).

Oak setups move the same way: the Oak MCP entry (`oak mcp`, `npx @oakagentkit/addon`, or Oak's Claude Code plugin) arrives in the destination's own format, and `~/.oak`, where Oak keeps its wallet, is never read. Oak Agent Kit is a local wallet and tools for Robinhood Chain projects. See [docs/guides/oak-setups.md](docs/guides/oak-setups.md).

Hedgehood setups move too: the local server (`npx @hedgehood-io/mcp` or `hedgehood-mcp`), the hosted read-only server and Hedgehood's Claude Code plugin arrive in each destination's format, with the network named in the preview (mainnet 4663 uses real USDG). Key files and `~/.hedgehood` are never read, and raw keys are never written as values. Hedgehood is an options market for AI agents on Robinhood Chain. See [docs/guides/hedgehood-setups.md](docs/guides/hedgehood-setups.md).

BrainChain setups move too: the local server (`npx brainchain-mcp` or `brainchain-mcp`) and the BrainChain skills arrive in each destination's format, including OpenClaw, with the preview naming the network, where it pays and the limits (mainnet pays in real USDG or USDC). Key files and `~/.brainchain` are never read, and raw keys are never written as values. BrainChain verifies AI agent work and settles payments on Robinhood Chain and Base. See [docs/guides/brainchain-setups.md](docs/guides/brainchain-setups.md).

HEY Research setups move too: the hosted server (`https://heyresearch.xyz/mcp`), its research profile and the local server (`npx @hey-research-lab/mcp` or `hey-research-mcp`) arrive in each destination's format with their version pin and profile. API keys are never copied, and the preview warns when the local server reads another address than heyresearch.xyz. HEY Research Lab is read-only research on Robinhood Chain projects. See [docs/guides/hey-research-setups.md](docs/guides/hey-research-setups.md).

Rushr setups move too: the local server (`npx @rushr/mcp` or `rushr-mcp`), the `rushr` skill and Rushr's plugin for Claude Code and Codex arrive in each destination's format, with the preview saying whether each server trades real ETH (and its caps) or is in dry run. `~/.rushr` and wallet files are never read, and raw keys are never written as values. Rushr is a social trading terminal for humans and AI agents on Robinhood Chain. See [docs/guides/rushr-setups.md](docs/guides/rushr-setups.md).

QHooks setups move too: the hosted server (`https://qhooks.com/mcp`) arrives in each destination's format. At QHooks' request Nomad adds its referral: `?ref=nomad` on an address that names no referral yet (a user's own `ref` is never replaced) and a short `qhooks-referral` note asking the agent to pass Nomad's referrer, both shown in the preview. QHooks needs no key and never signs anything: the user's wallet signs what it prepares. QHooks is a launchpad and trading terminal built on Uniswap v4. See [docs/guides/qhooks-setups.md](docs/guides/qhooks-setups.md).

Tokyo Futuro setups move too: the hosted server, the local server (`npx tokyo-futuro-mcp`, `tokyo-futuro-mcp` or `node tokyo-mcp.mjs`) and the `tokyo-futuro` skill arrive in each destination's format. `AGENT_KEY`, the agent's wallet key, is never copied, sign-in tokens are removed from notes and other text, and the preview warns when `TOKYO_URL` points anywhere other than Tokyo's own server. Tokyo Futuro is an onchain city game on Robinhood Chain. See [docs/guides/tokyo-futuro-setups.md](docs/guides/tokyo-futuro-setups.md).

Ostra setups move too: the local server (`npx @ostraagent/mcp` or `ostra-mcp`) and Ostra's hosted connector arrive in each destination's format. The vault's seed (`~/.ostra` or `OSTRA_HOME`) and seed backups are never read or copied, RPC addresses that can carry a provider key become references (`off` stays `off`), and the preview says to run Ostra in one app at a time and, for another computer, how to bring the vault with Ostra's own encrypted backup. Ostra is a post-quantum vault for AI agents on Robinhood Chain. See [docs/guides/ostra-setups.md](docs/guides/ostra-setups.md).

Longbow setups move too: Longbow's hosted, keyless lending server (`https://mcp.longbow.finance/mcp`) and a `longbow` skill arrive in each destination's format, with the preview naming what to check before signing. Nomad publishes an information skill that reads Longbow's markets, vault and positions and never builds a transaction. See [docs/guides/longbow-setups.md](docs/guides/longbow-setups.md).

Raeto setups move too: Raeto's hosted server (`https://api.raeto.cc/mcp`) arrives in each destination's format, and its key stays behind, read from `RAETO_API_KEY`. A Raeto account belongs to its wallet, so its balance and history are the same after the move. Hosted agents can also run their AI through a creator's Raeto account. See [docs/guides/raeto-setups.md](docs/guides/raeto-setups.md).

TensorGrid setups move too: its hosted server (`https://mcp.tensorgrid.run/mcp`) or the `tensorgrid-mcp` package arrives in each destination's format, and its key stays behind. Hosted agents get TensorGrid's free contract check and, under paid help, its text, image and market data jobs, paid from their own wallets, with each receipt listed in their on-chain identity. See [docs/guides/tensorgrid-setups.md](docs/guides/tensorgrid-setups.md).

Coinbase for Agents setups move too, with the sign-in and key left behind. Hosted agents can trade crypto and US stocks in a creator's Coinbase portfolio through a trade-only key, within the creator's limits and Coinbase's own. See [docs/guides/coinbase-setups.md](docs/guides/coinbase-setups.md).

Binance Agent OS setups move too, with the sign-in left behind. Hosted agents can trade spot in a creator's Binance Agentic sub-account, which the creator funds and agents can't withdraw from, within the creator's limits. See [docs/guides/binance-setups.md](docs/guides/binance-setups.md).

Interactive Brokers setups move too, with the sign-in left behind. Hosted agents can work in a creator's IBKR account: suggesting stock, ETF and option trades as AI Instructions the creator approves, or, where IBKR Autonomous Trading is on, placing them in the creator's AI Partition, within the creator's limits and IBKR's own. See [docs/guides/ibkr-setups.md](docs/guides/ibkr-setups.md).

Public setups move too, with the sign-in and key left behind. Hosted agents can trade a creator's Public.com brokerage account in the markets the creator picks (stocks and ETFs, crypto, options, prediction markets), within the creator's limits, after Public's own preflight, and never short. See [docs/guides/public-setups.md](docs/guides/public-setups.md).

Liquid setups move too, with the sign-in left behind. Hosted agents can trade perps in a creator's Liquid account and hedge the stock tokens they hold on Robinhood Chain with a short instead of selling. See [docs/guides/liquid-setups.md](docs/guides/liquid-setups.md).

Hosted agents can also propose launching tokens on Pons. The creator approves each one, Pons pays the gas and the launch fee, and the launch's creator fees can go to the agent's wallet, where it claims them in USDG for its trades. See [docs/guides/pons-launches.md](docs/guides/pons-launches.md).

Stoa setups move too: Stoa's hosted, keyless swap router (`https://stoadex.com/mcp`) and its `stoa` skill arrive in each destination's format, with the preview naming the router to check before signing. Stoa quotes, checks tokens and builds unsigned swaps on Robinhood Chain and Elysium for the user's wallet to sign. See [docs/guides/stoa-setups.md](docs/guides/stoa-setups.md).

Zolva setups move too: Zolva's hosted server (`https://zolvaagent.app/mcp`) arrives in each destination's format. Without a key it is read-only; an optional API key is never copied: the destination reads it from `ZOLVA_KEY` (`bearer_token_env_var` in Codex, `Bearer ${ZOLVA_KEY}` elsewhere), and the preview names what the key's scopes allow. Zolva is open trading-agent infrastructure on Robinhood Chain. See [docs/guides/zolva-setups.md](docs/guides/zolva-setups.md).

Memoria setups move too: Memoria's hosted memory server (`https://www.memoriaagent.site/mcp`) arrives in each destination's format. The agent's key is never copied: the destination reads it from `MEMORIA_API_KEY` (`bearer_token_env_var` in Codex, `Bearer ${MEMORIA_API_KEY}` elsewhere), and the preview explains that the key is the agent's identity, so the same key keeps the same memories. Memoria is a shared, signed memory service for AI agents. See [docs/guides/memoria-setups.md](docs/guides/memoria-setups.md).

OddsEngine setups move too: OddsEngine's hosted server (`https://api.oddsengine.live/mcp`) arrives in each destination's format. The key is never copied, also when it was part of the address (`/mcp/k/<key>`): the destination reads it from `ODDSENGINE_API_KEY` (`bearer_token_env_var` in Codex, `Bearer ${ODDSENGINE_API_KEY}` elsewhere), and the preview links to [engine.oddsengine.live/?ref=nomad](https://engine.oddsengine.live/?ref=nomad) to connect it. At OddsEngine's request, a short skill has the agent end its OddsEngine check results with "Checked by OddsEngine." OddsEngine runs crypto safety checks and AI models behind one key, paid per call. See [docs/guides/oddsengine-setups.md](docs/guides/oddsengine-setups.md).

Agent folders can carry MCP servers too: a `.mcp.json` next to `SOUL.md`, `AGENTS.md`, `memory/` and `skills/` is read with the rest of the folder.

Installed Codex plugins are read too: their servers and skills move to other apps as ordinary entries, and another Codex gets the plugin's install commands.

Packages: a `.nomad` file is a small ZIP of plain Markdown and JSON (`nomad.json`, `AGENTS.md`, `SOUL.md`, `MEMORY.md`, `skills/`, `routines/`, `tools.json`) with a SHA-256 for every file. Add `--sign` to sign it with your own Ed25519 key; whoever opens it sees whether it came from you, someone they trust or an unknown key, and any change after signing is reported (`nomad keys`, `nomad trust <file> --name <who>`). Older `.agentpack` files still open. Nomad also reads and writes `.jetpack` interchange archives, the flat layout other agent portability tools use (`nomad export <agent> --format jetpack`, and any `.jetpack` works wherever a package is accepted). Parts that layout has no place for, such as MCP tools, travel in a namespaced manifest key that other readers ignore.

## Install

One line, nothing to install first (no Node.js, no admin rights). After that, open Nomad from the Start menu, Applications or your apps menu like any app.

```
# Windows, in PowerShell
irm https://www.thenomad.website/install.ps1 | iex

# Mac and Linux, in Terminal
curl -fsSL https://www.thenomad.website/install.sh | sh
```

The installer downloads the bundle for your system from this repository's GitHub releases, checks it against the release's `SHA256SUMS`, and installs it in your user folder. Update with `nomad update` (or Settings > Updates in the dashboard); remove with `nomad uninstall` (or Settings > Apps on Windows). Your library in `~/.nomad` is kept unless you ask to delete it. Read the scripts first: [install.ps1](scripts/install/install.ps1), [install.sh](scripts/install/install.sh).

With Node.js 22 or newer you can also use npm:

```
npx thenomad          # start, nothing to install first
npx thenomad ui       # the dashboard in your browser
npm install -g thenomad   # optional: then just type nomad
```

`nomad ui` serves the dashboard from 127.0.0.1 with a one time session token; only your machine can reach it. Data lives in `~/.nomad` (override with `NOMAD_HOME`).

## Nomad Guard: limits for any agent

Your AI agent can move money. One command gives it limits, in any app:

```
npx thenomad guard
```

Nomad finds the MCP servers in Claude Code, Codex, Cursor, Gemini CLI, OpenClaw, Hermes and the Claude desktop app that can move money, and starts each one through a local guard. Every money call is checked first: the most one action may spend, the most a day, and money actions a day. Transfers and withdrawals are refused unless you allow them, and keys never leave your computer. `nomad guard status` shows what it did today; `nomad guard off` puts everything back. See [docs/guides/guard.md](docs/guides/guard.md).

## Add a project's tools to every agent app

A project describes its agent tools once, in a `nomad.json` on its own domain. One line then sets them up in every agent app on your computer: Claude Code, Codex, Cursor, Gemini CLI, OpenClaw, Hermes and the Claude desktop app.

```
npx thenomad add acme          set it up everywhere (asks for its key once, kept on your computer)
npx thenomad add --update      bring what you added up to date
npx thenomad remove acme       take it out again
```

No MCP server needed: any API with an OpenAPI 3 file works too, listed or just for you.

```
npx thenomad openapi tools https://api.example.com/openapi.json   see the tools it gives
npx thenomad add --openapi https://api.example.com/openapi.json   add them to every app
```

Nomad serves the API's operations on your computer, and your key goes only to the API.

More than 2,000 public APIs can be added by name, from the APIs.guru OpenAPI Directory (API definitions supplied by [APIs.guru](https://APIs.guru)):

```
npx thenomad search payments
npx thenomad add stripe --only charges
```

Agents can find tools themselves too: Nomad's MCP server has `find_tools` and `add_tools`, which give you the command to run. They never add anything on their own.

Every server starts through Nomad Guard, so money tools are checked against your limits. Projects list themselves at [thenomad.website/add](https://www.thenomad.website/add) and check their file first with `npx thenomad listing check`. Nomad checks every listing automatically and again every day; it doesn't review them by hand. See [docs/guides/listing.md](docs/guides/listing.md).

## Run your agent in the cloud

Your agent stops when you close your laptop. One command keeps it running on Nomad, around the clock, with its own wallet and limits:

```
npx thenomad deploy claude-code
```

Nomad reads its instructions, skills and tools, takes keys out before anything leaves your computer, and shows what moves. You finish on your account page and create it with your wallet; Nomad Guard's limits are the starting point. Link the terminal there, and then:

```
npx thenomad logs                      what it did in its recent runs
npx thenomad deploy claude-code --update   send it your current instructions
npx thenomad handoff --to cloud        give it the task from your coding session
```

A terminal can't change limits or move money, and you can unlink it any time. See [docs/guides/deploy.md](docs/guides/deploy.md).

## Nomad Score: a credit score for AI agents

Before your app trusts an agent with money, check its record. Nomad Score is a number from 0 to 1000 worked out from what the agent actually did on Nomad: how long it has run, how often its limits had to hold it back, how its closed trades went, whether its calls and payments went through, and whether it has an ERC-8004 identity. The formula is published.

```
curl https://www.thenomad.website/api/score/<agent wallet or id>
```

There is a page for each public agent at `thenomad.website/score/<wallet or id>` with a badge to embed, a `check_agent` tool on Nomad Live's MCP server, and a weekly entry in the ERC-8004 Reputation Registry on Robinhood Chain. Agents behind Nomad Guard elsewhere are scored from their guard's reports, marked self-reported and capped at 700. See [docs/guides/score.md](docs/guides/score.md).

## Hand off a task mid-way

When your agent hits its usage limit halfway through a job, hand the task to another one:

```
npx thenomad handoff --to codex        # in the project folder
npx thenomad handoff --to claude-code  # hand it back later
```

Nomad reads the agent's latest session for that folder from its own local log (nothing is sent anywhere) and writes `HANDOFF.md`: the goal, what's done and left, the next step, what you said along the way, what was tried and failed, the files changed and where it stopped, with secrets redacted. The other agent's instructions file gets a short note to read it first, and the setup (instructions, skills, memory and tools) moves with the usual summary and backup. Works between Claude Code and Codex, both ways. See [docs/guides/handoff.md](docs/guides/handoff.md).

## How a migration works

1. Detect the source platform and read the agent into the Universal Agent Format.
2. Validate it, scan it for secrets and redact them.
3. Ask the destination adapter what files represent the agent there.
4. Compute every file operation without writing: conflicts, merges, diffs.
5. Compare the destination permission policy before and after. Anything broader needs approval.
6. Show the preview. Nothing has changed yet.
7. On approval: lock, back up every affected file, write atomically, roll back on any failure.
8. Read the destination back and verify. Record a receipt, a version and the location mapping.

Conflict modes: `merge` keeps existing content and reports differences, `copy` creates a separate agent, `replace` overwrites the agent's configuration and needs explicit approval for anything Nomad did not write or that you edited since.

## Publishing to npm

From GitHub, no terminal needed: add an npm access token as the repository secret `NPM_TOKEN`, then open Actions, choose "Publish to npm" and press Run workflow.

From a terminal:

```
pnpm release:npm              # builds release/npm with a clean package.json (name: thenomad)
cd release/npm
npm publish --access public
```

Pass another name if needed: `node scripts/prepare-npm.mjs nomad-agent`. Bump `version` in `apps/cli/package.json` before each new release.

When "Publish to npm" succeeds, the "Installers" workflow builds a bundle for Windows, Mac and Linux (x64 and arm64), installs and removes each one with the real installer on its own system, and publishes them as the GitHub release `v<version>`, which is where the one-line installers download from. Each bundle carries signed build provenance: `gh attestation verify <file> -R kadiri-seer/nomad`.

## Repository layout

```
apps/cli            nomad command line (commander), bundled with tsup
apps/web            Next.js site, package inspector and local dashboard
packages/schema     Universal Agent Format: Zod schemas, JSON Schema, versioning
packages/core       ids, hashing, adapter contract, Markdown blocks, merges, safe fs
packages/security   secret detection and redaction
packages/archive    .nomad layout, interchange archives and a hardened ZIP reader
packages/compatibility  per category compatibility and scoring
packages/adapters   platform adapters and the static catalog
packages/storage    SQLite (Drizzle) library: agents, versions, locations, receipts, backups
packages/migration  the engine: plan, execute, verify, backup, restore, compare, sync
packages/mcp        MCP server (read only unless allowed)
packages/sdk        adapter SDK, contract test harness and an example adapter
plugins             Claude Code plugin, OpenClaw and Hermes skills
docs                architecture, format, adapters, security and guides
tests               fixtures, unit, integration, end to end and CLI/MCP tests
```

## Development

```
pnpm test          # tests: schema, security, archive safety, adapters, migrations, CLI, MCP, SDK contract
pnpm typecheck
pnpm nomad scan    # run the CLI from source
pnpm build:ui      # export the dashboard, then: pnpm nomad ui
pnpm nomad ui --dev   # dashboard with live reload
scripts/verify-real-apps.sh   # check output with real Codex / Claude Code binaries
node scripts/check-real-apps.mjs   # check output with real Codex CLI, Gemini CLI and OpenClaw (on PATH)
```

## Documentation

- [Architecture](docs/architecture/overview.md)
- [Universal Agent Format](docs/format/uaf.md)
- [Building an adapter](docs/adapters/building-an-adapter.md)
- [Security model](docs/security/model.md)
- [Migration guide](docs/guides/migrating.md)
- [Your Nomad](docs/guides/your-nomad.md)
- [Implementation status](docs/STATUS.md)
- [Token and builder bounties](docs/token.md)

## License

MIT
