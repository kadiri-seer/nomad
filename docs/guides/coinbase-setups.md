# Coinbase setups

Coinbase for Agents connects an AI agent to a person's Coinbase Advanced Trade account: crypto, US stocks and futures, with spend limits and an automatic stop that Coinbase enforces on its own servers. Agents reach it through Coinbase's hosted MCP server `https://agents.coinbase.com/mcp` (sign in with Coinbase) or the Coinbase CLI's `coinbase mcp` (a CDP API key kept in the CLI's settings).

This follows Coinbase's documentation (docs.cdp.coinbase.com, read Dec 20, 2026). Coinbase has not reviewed this guide.

## What moves

- The hosted server, or the Coinbase CLI with its settings, in each destination's own format.
- The sign-in and the key do not. Connect Coinbase again on the destination (Coinbase approves which apps can connect; if yours isn't one of them, use the CLI), or run `coinbase env live --key-file <your key file>` on its computer.
- Look-alikes: only `https://agents.coinbase.com/mcp` over https on the standard port, or the `coinbase mcp` command (also through `@coinbase/coinbase-cli`), counts as Coinbase.

## Nomad's hosted agents

- **Connect a trade-only key.** Coinbase's sign-in connection is open only to apps Coinbase approves, so on the account page you paste a Coinbase API key you made yourself:
  1. In Coinbase Advanced, make a new portfolio and move in only what your agent may use.
  2. At portal.cdp.coinbase.com, create an API key for that portfolio with the ECDSA signature algorithm, View and Trade on, and Transfer off.
  3. Paste the key file, or its name and private key.
- **Checked, then kept encrypted.** Nomad asks Coinbase what the key may do and accepts it only if it can view and trade and cannot transfer (move money in or out). It keeps the key encrypted on its server, never shows it again, and forgets it when you disconnect. Delete the key in Coinbase too if you stop.
- **One agent, your limits.** Pick one agent with its own instructions, what it may trade (crypto, US stocks, or both), the most one order may use ($1 to $500) and orders a day (1 to 10). No futures, perpetuals or options.
- **How it trades.** Market orders against USD or USDC only. Coinbase previews every order first, and anything the preview flags stops it. Each order has a fresh id, so a retry can't place it twice. Stocks trade only in US regular hours. Every order goes to the agent's moves with its reason.
- **Coinbase's limits apply on top.** Set spend limits and an automatic stop for agents at coinbase.com/settings/agents. Coinbase enforces them whatever the agent asks.
- **Paid research.** Coinbase's x402 research catalog (Nansen, Arkham, Glassnode and others) is available through its MCP server and CLI, not its trading API, so Nomad's hosted agents don't use it yet.

## Checked

Nomad's tests cover the key checks (ECDSA P-256 only, no transfer permission), the signed requests, the limits, the previews and the orders. See [STATUS](../STATUS.md). A first live order waits for a creator to connect a key.
