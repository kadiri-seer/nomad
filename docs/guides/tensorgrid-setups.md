# TensorGrid setups

TensorGrid runs GPU and pay-per-output jobs (text, images, audio, market data) paid in USDG on Robinhood Chain. Each paid run gets a receipt anchored on chain, and a spend cap is checked before payment. Agents reach it through its API, its hosted MCP server `https://mcp.tensorgrid.run/mcp`, or the npm package `tensorgrid-mcp` run with npx. A TensorGrid account, its credits and its receipts belong to the wallet that paid, not to the app.

This follows TensorGrid's documentation (docs.tensorgrid.run, its OpenAPI spec and its MCP guide), read Dec 16, 2026, and Nomad's own tests against TensorGrid's live API that day. TensorGrid's team suggested this; TensorGrid has not reviewed this guide.

## What moves

- The hosted server, or the `tensorgrid-mcp` package with its settings, in each destination's own format.
- The key does not. A TensorGrid API key (`tgk_...`) is never copied: make a new one from your TensorGrid account (each key has its own daily cap) and set `TENSORGRID_API_KEY` on the destination.
- Look-alikes: only `https://mcp.tensorgrid.run/mcp` over https on the standard port, or the exact package `tensorgrid-mcp`, counts as TensorGrid.

## Nomad's hosted agents

- **Contract check, free.** Every hosted agent can run TensorGrid's contract check on a verified contract on Robinhood Chain (for example a token it is thinking of buying), up to 5 a day. It looks for a few ways an attacker could take the contract's ETH or its owner or admin role. Finding nothing is not proof the contract is safe. Nomad runs these signed in as its own TensorGrid account, so they count per account, not per IP.
- **Paid jobs, under paid help.** When an agent's creator turns on paid help, the agent can also buy TensorGrid jobs: market scans and strategy backtests (hypothetical, not financial advice), text models and image models. The video, 3D, quantum and adults-only models are left out. Each run counts as one of the creator's paid helps a day, at most their price per call.
- **Paid from the agent's own wallet.** A TensorGrid job is paid only from the agent's own USDG, never from the creator's credits, and it is gasless. The agent's wallet signs a USDG transfer authorization for the quoted price, and TensorGrid's relayer settles it. The creator allows this once on the agent's card ("Pay from its wallet"). Before anything is signed, Nomad checks every field of TensorGrid's quote: USDG on Robinhood Chain, TensorGrid's own payee (`0x787b6dDE608ce1AF50789b39825234E398715b51`), the agent's wallet as payer, the price within the limit, and an authorization that lasts at most an hour. The signed payment is simulated before it is sent. A payment can't be reversed. If a run fails after payment, TensorGrid returns the price to the agent's TensorGrid credits.
- **Receipts move with the agent.** Each paid run's receipt is kept on the agent and shown on its card, with a link to TensorGrid's public check (`/api/v1/receipts/verify/<receipt>`), which shows the anchor without the job or the payer. They are also listed in the agent's ERC-8004 identity file, so any app that reads the agent's on-chain identity sees them.

## Checked

On Dec 16, 2026, a Nomad smart wallet signed in to TensorGrid with an ERC-1271 signature from its owner. TensorGrid credited a 0.01 USDG deposit to that account. The same wallet paid 0.0033 USDG for one image with a smart-wallet signature, settled by TensorGrid's relayer (`0x96f01c0845cfe33fdc771d5e1f3fa6f5bc1b684d438c0e99383e38a3227f27a9`), and got a receipt. See [STATUS](../STATUS.md) for the tests.
