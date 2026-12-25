/**
 * Agent wallets: a Modular Account V2 per agent, owned by its creator's Google wallet, at a salt of its own (the
 * creator's main Nomad account is salt 0). Used in the browser (to create and withdraw) and on the server (to check a
 * registration and to send the runner's trades with its session key).
 */
import { createClient, getAbiItem, http, toFunctionSelector, type Address, type Chain, type Client, type Hex, type Transport } from "viem";
import { toAccount } from "viem/accounts";
import { PermissionBuilder, PermissionType, deferralActions, encodeDeferredActionWithSignature } from "@alchemy/smart-accounts";
import type { SmartAccount } from "viem/account-abstraction";
import { SESSION_DAYS } from "./shared";
import { PUBLIC_RPC, STOA_ROUTER } from "../accounts/chain";
import { LONGBOW_USDG_VAULT, MORPHO, MORPHO_ABI, VAULT_ABI } from "../longbow/shared";
import { IDENTITY_REGISTRY, REGISTRY_FUNCTIONS } from "../erc8004/shared";
import { JOB_BOARD } from "../tokyo/shared";
import { PONS_ESCROW } from "../pons/shared";
import { robinhood } from "../accounts/client";

/** A stand-in owner that knows only its address: enough to work out an account's address and how to deploy it. */
export function addressOnlyOwner(address: Address) {
  const no = async (): Promise<Hex> => {
    throw new Error("This owner cannot sign here.");
  };
  return toAccount({ address, signMessage: no, signTypedData: no, signTransaction: no });
}

/** A fresh salt for a new agent wallet (never 0, which is the main account). */
export const newSalt = () => BigInt(Date.now()) * 1000n + BigInt(Math.floor(Math.random() * 1000)) + 1n;

/**
 * Longbow, for agents whose creators turn on idle cash or borrowing: deposit, withdraw and redeem on Longbow's USDG
 * vault, and post collateral, borrow, repay and take collateral back on Morpho Blue (where Longbow's markets live).
 * Like Stoa's swap, where these pay out is checked by the runner's code (lib/server/longbow-vault.ts,
 * lib/server/longbow-loans.ts): always the agent's own wallet.
 */
const selector = (abi: readonly unknown[], name: string): Hex => toFunctionSelector(getAbiItem({ abi, name } as never) as never) as Hex;
export const LONGBOW_FUNCTIONS = {
  vault: ["deposit", "withdraw", "redeem"].map((n) => selector(VAULT_ABI, n)),
  morpho: ["supplyCollateral", "borrow", "repay", "withdrawCollateral"].map((n) => selector(MORPHO_ABI, n))
};

/** Whether a grant includes Longbow (its vault and Morpho Blue appear in it as the contracts it may call). */
export const grantUsesLongbow = (deferredAction: string) => {
  const da = deferredAction.toLowerCase();
  return da.includes(LONGBOW_USDG_VAULT.slice(2).toLowerCase()) && da.includes(MORPHO.slice(2).toLowerCase());
};

/** The runner key's permissions: approve any token, Stoa's swap, Longbow's vault and Morpho Blue, the ERC-8004 registry, Tokyo's job board and claiming Pons fees. */
export const sessionPermissions = () => [
  { type: PermissionType.FUNCTIONS_ON_ALL_CONTRACTS, data: { functions: [SESSION_FUNCTIONS.approve] } },
  { type: PermissionType.FUNCTIONS_ON_CONTRACT, data: { address: STOA_ROUTER, functions: [SESSION_FUNCTIONS.stoaSwap] } },
  { type: PermissionType.FUNCTIONS_ON_CONTRACT, data: { address: LONGBOW_USDG_VAULT, functions: LONGBOW_FUNCTIONS.vault } },
  { type: PermissionType.FUNCTIONS_ON_CONTRACT, data: { address: MORPHO, functions: LONGBOW_FUNCTIONS.morpho } },
  { type: PermissionType.FUNCTIONS_ON_CONTRACT, data: { address: IDENTITY_REGISTRY, functions: REGISTRY_FUNCTIONS } },
  // Tokyo Futuro's job board: accept, deliver and claim a job (what it is sent is checked in lib/server/tokyo.ts).
  { type: PermissionType.CONTRACT_ACCESS, data: { address: JOB_BOARD } },
  // Pons' fee escrow: claiming the agent's own creator fees in USDG (claimToken pays only the caller).
  { type: PermissionType.FUNCTIONS_ON_CONTRACT, data: { address: PONS_ESCROW, functions: [SESSION_FUNCTIONS.ponsClaim] } }
];

/** Whether a grant lets the key claim the agent's Pons creator fees (Pons' fee escrow appears in it). */
export const grantUsesPons = (deferredAction: string) => deferredAction.toLowerCase().includes(PONS_ESCROW.slice(2).toLowerCase());

/** Whether a grant lets the key work Tokyo Futuro's job board (the board appears in it). */
export const grantUsesTokyo = (deferredAction: string) => deferredAction.toLowerCase().includes(JOB_BOARD.slice(2).toLowerCase());

/** Whether a grant lets the key register the agent's ERC-8004 identity (the registry appears in it). */
export const grantUsesRegistry = (deferredAction: string) => deferredAction.toLowerCase().includes(IDENTITY_REGISTRY.slice(2).toLowerCase());

/** What the runner's key may do on an agent wallet: approve a token, swap on Stoa's router, and use Longbow. Nothing else. */
export const SESSION_FUNCTIONS = {
  approve: toFunctionSelector("approve(address,uint256)"),
  stoaSwap: toFunctionSelector("swap((address,address,address,(address,bool),(address,bool),uint256,uint256,address,uint256,address))"),
  ponsClaim: toFunctionSelector("claimToken(address)")
};

/**
 * The creator's grant of a session key to Nomad's runner on a new agent wallet: a signed deferred action that installs
 * the key with the runner's first operation. The key can only call approve (on any token, for any spender) and Stoa's
 * swap (paying out anywhere), until the deadline: it cannot transfer tokens or ETH itself, call anything else, or
 * change the wallet (its owner, modules or code). It can also sign for the wallet (ERC-1271), which Nomad's code uses
 * for one thing only: a USDG TransferWithAuthorization paying a Stoa agent service its listed price, which Nomad's
 * payment wallet then sends, paying the gas. Whom it approves, where a swap pays out and what it signs are checked by
 * the runner's code (lib/accounts/stoa-swap.ts, lib/server/stoa-services.ts), not on chain, so the runner's secret
 * guards every agent wallet. Checked against Robinhood Chain's real contracts: approve-and-swap from the runner's key
 * is accepted; a transfer, a swap call to any other contract, an ETH transfer and an upgrade are refused; any other key
 * is refused; and USDG accepts the key's signature for the wallet only when the grant includes signing (simulated
 * Nov 29, 2026 with a fresh wallet: the grant installed by the runner's first operation, a plain USDG transfer from
 * the key refused, a 0.01 USDG transferWithAuthorization signed by the key and sent by another wallet accepted, the
 * same signed by another key refused). The deadline ends the key's operations but not its signatures (the wallet still
 * accepted one after it in that simulation), so Nomad's code stops signing at the deadline itself
 * (lib/server/agent-api.ts signingAllowed); only the owner removing the key ends it on chain.
 */
export async function grantSession(account: SmartAccount, sessionAddress: Address, nowSeconds = Math.floor(Date.now() / 1000)) {
  const client = createClient({ account, chain: robinhood, transport: http(PUBLIC_RPC) }) as unknown as Client<Transport, Chain, SmartAccount>;
  const { entityId, nonce } = await deferralActions(client).getEntityIdAndNonce({ isGlobalValidation: false });
  const deadline = nowSeconds + SESSION_DAYS * 86_400;
  const builder = new PermissionBuilder({ client, key: { publicKey: sessionAddress, type: "secp256k1" }, entityId, nonce, deadline }).addPermissions({ permissions: sessionPermissions() });
  // The builder always leaves signing off; the grant turns it on so the key can sign Stoa payments for the wallet.
  (builder as unknown as { validationConfig: { isSignatureValidation: boolean } }).validationConfig.isSignatureValidation = true;
  const { typedData, fullPreSignatureDeferredActionPayload } = await builder.compileDeferred();
  const sig = await account.signTypedData(typedData);
  return { deferredAction: encodeDeferredActionWithSignature({ fullPreSignatureDeferredActionPayload, sig }), entityId, deadline };
}

/** Alchemy's single-signer validation module, which every agent wallet's session key is installed with. */
export const SINGLE_SIGNER_MODULE = "0x00000000000099DE0BF6fA90dEB851E2A2df7d83";

/**
 * Whether a grant lets the session key sign for the wallet: its install call packs the module, the entity and the
 * validation flags (1 = operations, 2 = signatures) together, so the flags can be read from the grant itself.
 */
export function grantSigns(deferredAction: string, entityId: number): boolean {
  const packed = `${SINGLE_SIGNER_MODULE.slice(2)}${entityId.toString(16).padStart(8, "0")}`.toLowerCase();
  const at = deferredAction.toLowerCase().indexOf(packed);
  if (at < 0) return false;
  const flags = parseInt(deferredAction.slice(at + packed.length, at + packed.length + 2), 16);
  return (flags & 2) === 2 && (flags & 4) === 0;
}
