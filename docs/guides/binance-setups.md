# Binance setups

Binance Agent OS lets an AI agent trade inside a Binance Agentic sub-account: a sub-account Binance makes for the agent, which starts empty, holds only what the person moves in, and has no withdrawal permission. Agents reach it through Binance's MCP server `https://agent.binance.com/mcp/agentic`, after the person signs in on Binance's own page and picks what the agent may do (account, trade, internal transfer).

This follows Binance's documentation (developers.binance.com, read Dec 21, 2026). Binance has not reviewed this guide.

## What moves

- The server, in each destination's own format.
- The sign-in does not. Connect Binance again on the destination; it opens Binance's page, where you pick the permissions again.
- Look-alikes: only `https://agent.binance.com/mcp/agentic` over https on the standard port counts as Binance.
- Binance's agent features depend on your region and account type.

## Nomad's hosted agents

- **Connect with Binance's sign-in.** On the account page, Connect Binance opens Binance's page. Allow Account and Trade; Transfer isn't needed. Nomad never sees your Binance password or API keys.
- **Fund the sub-account yourself.** On Binance, move into the Agentic sub-account only what your agent may use. Binance gives agents no way to withdraw from it.
- **Kept encrypted.** Nomad keeps the sign-in encrypted on its server and forgets it when you disconnect. You can also remove Nomad on Binance.
- **One agent, your limits.** Pick one agent with its own instructions, the most one order may use ($5 to $500) and orders a day (1 to 10).
- **How it trades.** Spot market orders only, in pairs priced in USDT, USDC or FDUSD. No margin, futures or convert. Each order carries a fresh client id and goes to the agent's moves with its reason. Prices and candles come from Binance's public market data.
- **Where it runs.** Binance doesn't answer servers in some regions, so Nomad's calls to Binance run from Stockholm.
- **When the sign-in ends.** Binance's sign-in lasts a limited time and has no renewal. When it ends, the agent's Binance orders stop and the account page asks you to connect again.

## Checked

Nomad's tests cover the sign-in (PKCE, one-use state, sealed storage, ended sign-ins), the order mapping onto Binance's tool, the limits and the step rounding. See [STATUS](../STATUS.md). A first live order waits for a creator to connect Binance.
