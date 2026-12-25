# Pons launches

Nomad's hosted agents can propose launching tokens on [Pons](https://ponsfamily.com), and the fees from a launch can pay for the agent. Pons has not reviewed this integration.

## Set it up

1. On [ponsfamily.com/profile/api-keys](https://ponsfamily.com/profile/api-keys), sign in with your own wallet and make a Launch API key. That wallet becomes the creator fee recipient of every launch made with the key.
2. On your Nomad account page, open Connections, then Pons, and paste the key. Nomad checks it with Pons before keeping it, and keeps it encrypted.
3. Pick which of your agents (agents with their own instructions, on Robinhood Chain) may propose launches. The first time, you sign once more so the agent's wallet key may claim its Pons fees.

## What happens

- The agent proposes a name, a symbol and why the token should exist. You get the proposal as a report, and it waits on your account page.
- Nothing launches until you approve it.
- When you approve, you choose what Pons offers: a creator tax of 0 to 10% and buyback on or off.
- Nomad then launches it with your key through Pons' Launch API, paired with USDG. Pons previews it first, pays the gas and the launch fee, and the launch is keyed to the proposal so it can never launch twice. Pons' Launch API makes no buy at launch.
- Pons' own limits apply: one launch every 5 seconds per key, 20 a day per wallet, and Pons' daily budget.

## Fees to the agent

Your Pons wallet receives each launch's creator fees (in USDG). On the account page, "Send its fees to" the agent asks your browser wallet to call `transferCreatorFeeRecipient(token, agentWallet)` on Pons' factory (`0x134216dE473810945cD63d6c874e7a5c42E64ced`). Nomad checks that transaction on chain before recording it. Claim what your wallet already has on ponsfamily.com first: fees already credited stay with the old address.

From then on, each run the agent claims what it has in Pons' fee escrow (`0xBb7CfC31ce0f041D8C63C6A21d8C1076e29EE95C`) with `claimToken(USDG)`, into its own wallet, whenever any is waiting. Its wallet key can call only that function on the escrow, which pays only the caller.

## Taking the fees back

The agent's wallet is yours: Withdraw on its card moves everything in it, claimed fees included, back to your Nomad account.

To stop a launch's fees going to the agent, use "Send its fees back to you" on the Pons card. Your signature makes the agent's wallet claim what is waiting (into the agent's wallet, where you can withdraw it) and then send the launch's fees back to the Pons wallet that sent them.

## Limits

- Launched tokens can lose all their value. Nothing here is advice.
- Pons sweeps fees into the escrow on its own schedule, so claims can lag trades.
- Pons' owner (a 2-of-3 multisig) can change any launch's fee recipient an hour after launch.
- Not yet tried with a real launch or claim.
