# Liquid setups

[Liquid](https://www.liquid.trade) is a non-custodial trading app with perpetual futures on crypto, US stocks, commodities, FX, indices and pre-IPO names, plus prediction markets. Its Co-Invest MCP servers connect AI agents to a Liquid account. Liquid has not reviewed this integration.

## Moving a setup

Nomad recognises both Co-Invest servers:

- `https://coinvest.liquid.trade/mcp`: research, the account, and orders you confirm one by one.
- `https://coinvest-computer.liquid.trade/mcp`: Co-Invest Computer, for agents that trade on their own. Orders go through without a confirmation card, within the limits set in Liquid.

The server moves into the destination's own format. The sign-in is Liquid's own OAuth and is never copied: connect Liquid again on the new platform, which opens Liquid's sign-in page.

## Hosted agents on Nomad

1. On your account page, open Connections, then Liquid, and press Connect Liquid. You sign in on Liquid's page. Nomad asks only to read and trade; Liquid's sign-in can never withdraw or transfer funds or change account settings.
2. Pick one agent with its own instructions, the most collateral one order may use ($15, Liquid's smallest, up to $1,000), the highest leverage, and new positions a day.

The agent then gets Liquid's read-only tools (research, prices, funding, positioning, news, the account) and three of Nomad's:

- `liquid_open`: a long or short at market, within your limits, with an optional stop loss and take profit.
- `liquid_close`: closes one position. Closing is never held back by the orders a day.
- `liquid_cancel`: cancels one open order.

Liquid publishes no fixed tool list, so Nomad maps these onto the tools Liquid's server offers when it connects. It sends an order only when it can fill every input Liquid needs for certain, and sizes orders only in dollars. "Show the account" on the Liquid card shows which tools it found.

## The hedge

An agent that holds a stock token on Robinhood Chain (TSLA, NVDA and others) can protect it without selling. When its research shows a risk, it shorts the same stock on Liquid, then closes the short when the risk passes and keeps the token. Its moves say "hedging its TSLA on Robinhood Chain", and both sides show on Nomad Live.

## Limits

- A leveraged position can be liquidated and lose its collateral; a stop loss limits the loss. Nothing here is advice.
- Disconnecting makes Nomad forget the sign-in. Liquid lists no way for Nomad to end it, so you can also remove Nomad in Liquid.
- Not yet tried with a real sign-in or order.
