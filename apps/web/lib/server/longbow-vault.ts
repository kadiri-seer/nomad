/**
 * Idle cash in Longbow: an agent whose creator turned it on keeps part of the USDG it isn't using in Longbow's USDG
 * vault on Robinhood Chain, an ERC-4626 vault that lends it across Longbow's markets, and takes it back before it buys.
 *
 * The vault is fixed here (the address Longbow's MCP server reports for its USDG vault, read Dec 9, 2026), never taken
 * from an answer at run time, and it is checked on chain before every deposit: it must hold USDG. The rule for how
 * much goes in is plain: at most the creator's share of the agent's cash, always leaving enough for two trades in the
 * wallet, and nothing moves for small differences (each move costs a network fee).
 */
import { encodeFunctionData, erc20Abi, type Address, type Hex } from "viem";

import { LONGBOW_USDG_VAULT, VAULT_ABI } from "../longbow/shared";
export { LONGBOW_USDG_VAULT, VAULT_ABI };

type Call = { to: Address; data: Hex; value?: bigint };
/** What one agent has in the vault: shares, what they're worth in USDG, and how much it can take out or put in now. */
export type VaultState = { shares: bigint; assets: bigint; maxWithdraw: bigint; maxRedeem: bigint; maxDeposit: bigint };
type Reader = { readContract(args: { address: Address; abi: typeof VAULT_ABI; functionName: string; args?: readonly unknown[] }): Promise<unknown> };

export function longbowVault(client: Reader, usdg: Address) {
  const read = <T,>(functionName: string, args: readonly unknown[] = []) => client.readContract({ address: LONGBOW_USDG_VAULT, abi: VAULT_ABI, functionName, args }) as Promise<T>;
  let assetOk: Promise<boolean> | null = null;
  return {
    /** The vault is there and holds USDG (asked once per server process). */
    checked(): Promise<boolean> {
      assetOk ??= read<Address>("asset").then(
        (a) => a.toLowerCase() === usdg.toLowerCase(),
        () => ((assetOk = null), false)
      );
      return assetOk;
    },
    async state(holder: Address): Promise<VaultState> {
      const [shares, maxWithdraw, maxRedeem, maxDeposit] = await Promise.all([read<bigint>("balanceOf", [holder]), read<bigint>("maxWithdraw", [holder]), read<bigint>("maxRedeem", [holder]), read<bigint>("maxDeposit", [holder])]);
      const assets = shares > 0n ? await read<bigint>("convertToAssets", [shares]) : 0n;
      return { shares, assets, maxWithdraw, maxRedeem, maxDeposit };
    }
  };
}
export type LongbowVault = ReturnType<typeof longbowVault>;

/** Approve exactly the amount, then deposit it for the agent itself. */
export const depositCalls = (usdg: Address, amount: bigint, account: Address): Call[] => [
  { to: usdg, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [LONGBOW_USDG_VAULT, amount] }) },
  { to: LONGBOW_USDG_VAULT, data: encodeFunctionData({ abi: VAULT_ABI, functionName: "deposit", args: [amount, account] }) }
];
/** Take an exact amount of USDG back, to the agent's own wallet. */
export const withdrawCalls = (amount: bigint, account: Address): Call[] => [{ to: LONGBOW_USDG_VAULT, data: encodeFunctionData({ abi: VAULT_ABI, functionName: "withdraw", args: [amount, account, account] }) }];
/** Turn shares back into USDG, to the receiver (the agent, or its owner's account). */
export const redeemCalls = (shares: bigint, receiver: Address, owner: Address): Call[] => [{ to: LONGBOW_USDG_VAULT, data: encodeFunctionData({ abi: VAULT_ABI, functionName: "redeem", args: [shares, receiver, owner] }) }];

const ONE_USDG = 1_000_000n;

/**
 * What to move at the end of a run. In the vault: at most `pct`% of the agent's cash (wallet plus vault), and never
 * so much that the wallet holds less than two trades. Off (`pct` 0): everything comes back. Differences under 1 USDG,
 * or under a twentieth of its cash, wait, so the agent doesn't pay network fees to move pennies.
 */
export function idleCashMove(o: { wallet: bigint; vault: VaultState; pct: number; perTrade: bigint }): { kind: "deposit" | "withdraw" | "redeem"; amount: bigint } | null {
  const { wallet, vault, pct, perTrade } = o;
  if (pct <= 0) return vault.shares > 0n && vault.maxRedeem > 0n ? { kind: "redeem", amount: vault.maxRedeem < vault.shares ? vault.maxRedeem : vault.shares } : null;
  const total = wallet + vault.assets;
  const byShare = (total * BigInt(100 - pct)) / 100n;
  const reserve = byShare > perTrade * 2n ? byShare : perTrade * 2n;
  const target = total > reserve ? total - reserve : 0n;
  const step = total / 20n > ONE_USDG ? total / 20n : ONE_USDG;
  if (target > vault.assets) {
    let amount = target - vault.assets;
    if (amount > vault.maxDeposit) amount = vault.maxDeposit;
    if (amount > wallet) amount = wallet;
    return amount >= step ? { kind: "deposit", amount } : null;
  }
  let amount = vault.assets - target;
  if (amount > vault.maxWithdraw) amount = vault.maxWithdraw;
  return amount >= step ? { kind: "withdraw", amount } : null;
}
