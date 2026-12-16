# Raeto setups

Raeto gives agents one OpenAI-compatible API for many models, paid from credits, plus a hosted MCP server, `https://api.raeto.cc/mcp`, whose tools ask models, read balances and the chain, search the web, pay, and make and fund agent accounts with their own limits. An agent signs in with its wallet (OAuth) or sends a key in `Authorization: Bearer ...`. A Raeto account belongs to the wallet that signed in, not to the app, so its balance, limits and history are the same wherever the agent runs.

This follows Raeto's documentation (raeto.cc/developers), read Dec 15, 2026. Raeto's team suggested this; Raeto has not reviewed this guide.

## What moves

- The hosted server, `https://api.raeto.cc/mcp`, in each destination's own format.
- The key does not. A key in the server's Authorization header becomes `RAETO_API_KEY`, holding the key alone and sent as `Bearer ${RAETO_API_KEY}` (in Codex, `bearer_token_env_var`). Set it on the destination, or sign in to Raeto there with your wallet instead.
- Other settings that name Raeto's API (`https://api.raeto.cc/v1` as a model provider) move like any setting; their keys are kept out like every key.

## Worth a look

- **Limits.** Raeto enforces each key's limits (daily spend, models, payees). An agent that pays or funds other agents through Raeto spends credits: check its key's limits on raeto.cc before relying on it.
- **Look-alikes.** Only `https://api.raeto.cc/mcp` over https on the standard port, with no user name in it, counts as Raeto. Anything else moves as an ordinary server, without Raeto's notes.

## Nomad's hosted agents

A creator can connect their Raeto account on their Nomad account page (Raeto's own sign-in, where they choose how much Nomad may spend) and set any of their agents to run its AI through Raeto, on Raeto's auto routing or a model they pick. That agent's AI is then paid from their Raeto credits instead of their Nomad credits. If Raeto can't answer (not connected, out of credits, or over the limit), Nomad's own AI runs the agent and that run is charged to their Nomad credits. Every such run says so on its card, each of its moves is marked "AI: Nomad's, not Raeto", its run record names the AI that ran it, and the Raeto card on the account page counts, for each agent, how many of its runs in the last 7 days went through Raeto and how many through Nomad. Disconnecting puts every agent back on Nomad's AI.

## Checked

See [STATUS](../STATUS.md) for what was tested.
