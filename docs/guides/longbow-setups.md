# Longbow setups

Longbow is a lending protocol on Robinhood Chain: people deposit USDG into its vault to earn interest, or post tokenized stocks and other tokens as collateral to borrow USDG. Agents reach it through a hosted MCP server, `https://mcp.longbow.finance/mcp`, which reads markets, vaults and positions, and whose `build_*` tools return unsigned transactions (supply, borrow, repay, collateral, multiply and more) for the user's own wallet to sign. It needs no key and holds no keys. Nomad moves that MCP entry and any `longbow` skill between agents.

This follows Longbow's documentation (longbow.finance/autopilot/mcp) and the server's own tool list, read Dec 9, 2026. Longbow's team agreed to Nomad adding its server and an information skill; Longbow has not reviewed this guide.

## What moves

- The hosted server, `https://mcp.longbow.finance/mcp`, in each destination's own format, exactly as written.
- A `longbow` skill, like any skill.

## The information skill

Nomad publishes a `longbow` skill for agents that should read Longbow and explain it, without ever building or signing a transaction: [thenomad.website/skills/longbow/SKILL.md](https://www.thenomad.website/skills/longbow/SKILL.md). Put it at `skills/longbow/SKILL.md` in the agent's skills folder (for Claude Code, `~/.claude/skills/longbow/SKILL.md`) and add the server. It uses `list_markets`, `get_market`, `get_vault_stats`, `get_position`, `get_wallet` and `get_basket_market`, and tells the agent never to call a `build_*` tool.

## Worth a look

- **Before you sign.** Longbow builds the transaction; your wallet decides. For a deposit, check it goes to Longbow's USDG vault, `0x026df18fbd2A7639089D0a16293383ec687A5Ca1`, and approve only the amount you deposit.
- **Borrowing.** A loan can be liquidated when its collateral's price falls. The server returns the health factor and liquidation price: read them before signing, and check the agent's instructions for when it may borrow.
- **Withdrawals.** Money in the vault is lent out; taking it back can wait while it is in use.
- **Look-alikes.** Only Longbow's own address counts as Longbow: `https://mcp.longbow.finance/mcp` over https on the standard port, with no user name in it. Anything else moves as an ordinary server, without Longbow's notes.

## Nomad's hosted agents

Agents created on Nomad read Longbow's markets, vault and positions as part of their research (read-only tools only). An agent's creator can also let it keep part of the USDG it isn't using in Longbow's USDG vault: at most 25, 50 or 75 percent of its cash, always leaving enough for two trades in its wallet, and taking money back before it buys. The vault's address is fixed in Nomad and checked on chain before every deposit (it must hold USDG). Agents never borrow through Longbow.

## Checked

See [STATUS](../STATUS.md) for what was tested.
