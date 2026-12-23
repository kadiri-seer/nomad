# Interactive Brokers setups

IBKR AI Integration connects an AI agent to a person's Interactive Brokers account through IBKR's MCP server `https://api.ibkr.com/v1/api/mcp-public`. The person logs in on IBKR's own page and picks the account. By default the agent reads the account and saves AI Instructions, which the person reviews and turns into orders on an IBKR platform. Accounts IBKR approves for IBKR Autonomous Trading also let the agent place orders itself inside a funded AI Partition, walled off from the rest of the account.

This follows IBKR's AI Integration pages and FAQ (interactivebrokers.com, read Dec 23, 2026). IBKR has not reviewed this guide.

## What moves

- The server, in each destination's own format. IBKR's `/v1/api/mcp` address counts too.
- The sign-in does not. Connect IBKR again on the destination; it opens IBKR's own login.
- Look-alikes: only `api.ibkr.com` over https on the standard port counts as IBKR.

## Nomad's hosted agents

- **Connect with IBKR's login.** On the account page, Connect Interactive Brokers opens IBKR's page. Nomad never sees your IBKR login. Nomad registers itself with IBKR the first time anyone connects.
- **Two modes.**
  - *Suggest*: the agent saves AI Instructions (market or limit) that you approve on an IBKR platform. Nothing reaches the market until you do. IBKR deletes instructions after 7 days.
  - *Trade*: the agent places orders in your AI Partition (market, limit, stop, stop-limit). This needs IBKR Autonomous Trading on your account (individual, non-margin accounts at IBLLC, IBKR Australia, Ireland or Singapore, after IBKR's knowledge check or 10 approved trades) and a partition you have funded.
- **Your limits.** Pick one agent with its own instructions, the most one order may use ($5 to $1,000), orders a day (1 to 10), and whether equity options are allowed. Nomad prices every order before sending it, from its limit or stop price or IBKR's price snapshot, and counts each option contract as 100 shares. Whole shares only, cash only, no short selling.
- **IBKR's limits apply on top.** Set Maximum Order Value, Order Rate Limit and Minimum Net Liquidation Value on your AI Partition. IBKR gives agents no way to deposit, withdraw or move money, or to change account settings.
- **What the agent sees.** IBKR's read-only tools (account summary, balances, positions, orders, trades, price snapshots and history, contract search) as IBKR offers them. Every order or instruction goes to the agent's moves with its reason.
- **When the sign-in ends.** Nomad renews it with IBKR's renewal token. When IBKR ends it (IBKR asks autonomous traders to renew every 7 days), the agent's IBKR orders stop and the account page asks you to connect again.
- **Stopping.** Stop the agent or disconnect on the account page; disconnecting also asks IBKR to revoke Nomad's sign-in. You can revoke it in IBKR's Client Portal under Manage Third-Party Consents too. Stopping doesn't cancel open orders or close positions: check them in IBKR.

## Checked

Nomad's tests cover the sign-in (registration, PKCE, one-use state, sealed storage, renewal, ended sign-ins, revocation), which of IBKR's tools are offered, the order mapping onto IBKR's own inputs, the pricing and the limits. IBKR publishes no tool list, so the tests use the tool names in Anthropic's directory and order tools of the kind IBKR's scopes describe. See [STATUS](../STATUS.md). A first live sign-in waits for a creator to connect IBKR.
