# Public setups

Public's MCP server connects an AI agent to a person's Public.com brokerage account: stocks and ETFs, options (including multi-leg orders), crypto, bonds and prediction markets. Agents reach it through Public's hosted server `https://mcp.public.com/mcp` (sign in with Public, or a Public API key) or Public's open-source local server `publicdotcom-mcp-server`, which reads `PUBLIC_COM_SECRET` and, optionally, `PUBLIC_COM_ACCOUNT_ID`.

This follows Public's API documentation and its server's tool list (public.com/api/docs, read Dec 23, 2026). Public has not reviewed this guide.

## What moves

- The hosted server or the local server, in each destination's own format.
- The sign-in and the key do not. Connect Public again on the destination, or set `PUBLIC_COM_SECRET` on its computer.
- Look-alikes: only `https://mcp.public.com/mcp` over https on the standard port, or the `publicdotcom-mcp-server` package, counts as Public.

## Nomad's hosted agents

- **Connect with Public's login.** On the account page, Connect Public opens Public's page. Nomad never sees your Public login. Nomad asks Public only to read and trade (`trading.read`, `trading.write`, `marketdata`) and for a renewal token. It never asks for the deposit, withdrawal, transfer or payment-method permissions Public also offers, so it can't move money.
- **One agent, your markets, your limits.** Pick one agent with its own instructions, the markets it may trade (stocks and ETFs, crypto, options, prediction markets), the most one order may use ($1 to $1,000) and orders a day (1 to 10).
- **How it trades.**
  - Stocks, ETFs and crypto: by dollars at market, or by quantity with market, limit, stop or stop-limit orders.
  - Options: bought to open and sold to close, plus call and put debit spreads, whose most they can lose is what they pay. No credit spreads or selling options to open.
  - Prediction markets: buying contracts at a limit price.
  - Public's preflight checks every order first, and anything it refuses stops it. Every order goes to the agent's moves with its reason.
- **No short selling.** Sells need a holding that Public's portfolio shows, and Public's short-selling tools are never offered to the agent.
- **What the agent sees.** Public's read-only tools as Public offers them: portfolio, orders, history, quotes, price history, instruments, option chains and greeks, bonds and prediction market events.
- **When the sign-in ends.** Nomad renews it with Public's renewal token. When Public ends it, the agent's Public orders stop and the account page asks you to connect again.
- **Stopping.** Stop the agent or disconnect on the account page; disconnecting also asks Public to revoke Nomad's sign-in. Stopping doesn't cancel open orders: check them in Public.

## Checked

Nomad's tests cover the sign-in (client document, read-and-trade permissions only, PKCE, one-use state, sealed storage, renewal, ended sign-ins, revocation), which of Public's tools are offered, the preflight, the order inputs, the limits, the holding check on sells, spreads and prediction market contracts. See [STATUS](../STATUS.md). A first live sign-in waits for a creator to connect Public.
