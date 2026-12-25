/**
 * Pons, shared by the account page and the server. A creator makes a Launch API key on ponsfamily.com with their own
 * wallet and gives it to Nomad. One of their agents with its own instructions may then propose launching a token (a name,
 * a symbol and why). Nothing launches until the creator approves it on their account page, choosing the creator tax and
 * buyback Pons offers; then Nomad launches it with their key, paired with USDG, and Pons pays the gas and the launch fee.
 * The creator can then send the launch's creator fees to the agent's wallet, which claims them as USDG for its trades.
 * Pons has not reviewed this integration.
 */
import { encodeFunctionData, keccak256, parseAbi, toHex, type Address, type Hex } from "viem";

export const PONS_API = "https://launchapi.ponsfamily.com";
export const PONS_SITE = "https://ponsfamily.com";
export const PONS_KEYS_PAGE = "https://ponsfamily.com/profile/api-keys";
/** Pons v3 on Robinhood Chain (docs.ponsfamily.com/v3/contracts, checked against the chain Dec 25, 2026). */
export const PONS_FACTORY: Address = "0x134216dE473810945cD63d6c874e7a5c42E64ced";
export const PONS_HOOK: Address = "0xB496109611aAFb4F4B3792fff19F7bc80e5D65Cc";
export const PONS_ESCROW: Address = "0xBb7CfC31ce0f041D8C63C6A21d8C1076e29EE95C";
/** Agents' launches pair with USDG, so their creator fees are paid in USDG. */
export const PONS_PAIR: Address = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168";

export const FACTORY_ABI = parseAbi(["function transferCreatorFeeRecipient(address token, address newRecipient)"]);
export const ESCROW_ABI = parseAbi(["function balanceOfToken(address recipient, address token) view returns (uint256)", "function claimToken(address token)"]);
export const HOOK_ABI = parseAbi([
  "function launches(bytes32 poolId) view returns (bool registered, bool memecoinIsCurrency0, address memecoin, address quoteToken, address creator, address buybackCreatorRecipient, uint16 creatorTaxBps, uint16 protocolFeeShareBps, uint16 buybackBurnBps, uint16 hookFeeBps, uint16 maxInternalPriceImpactBps, bool buybackEnabled, uint64 buybackVestingSeconds)"
]);

/** The call the creator's Pons wallet makes to send one launch's creator fees to the agent's wallet. */
export const feesToAgentData = (token: Address, agent: Address): Hex => encodeFunctionData({ abi: FACTORY_ABI, functionName: "transferCreatorFeeRecipient", args: [token, agent] });
export const claimData = (): Hex => encodeFunctionData({ abi: ESCROW_ABI, functionName: "claimToken", args: [PONS_PAIR] });

// ---- What a proposal may be ------------------------------------------------------------------------------------

export const NAME_MAX = 32;
export const SYMBOL_MAX = 10;
export const WHY_MAX = 400;
/** The most creator tax Pons allows on a launch (10%). */
export const TAX_MAX_BPS = 1000;

const NAME_RE = /^[A-Za-z0-9]+( [A-Za-z0-9]+)*$/;
const SYMBOL_RE = /^[A-Z0-9]+$/;

/** Checks a proposed name and symbol as Pons accepts them; returns them cleaned, or why not. */
export function checkToken(name: unknown, symbol: unknown): { ok: true; name: string; symbol: string } | { ok: false; why: string } {
  const n = String(name ?? "").replace(/\s+/g, " ").trim();
  const s = String(symbol ?? "").replace(/^\$/, "").trim().toUpperCase();
  if (!n || n.length > NAME_MAX || !NAME_RE.test(n)) return { ok: false, why: `The name must be 1 to ${NAME_MAX} letters, digits and single spaces.` };
  if (!s || s.length > SYMBOL_MAX || !SYMBOL_RE.test(s)) return { ok: false, why: `The symbol must be 1 to ${SYMBOL_MAX} letters and digits.` };
  return { ok: true, name: n, symbol: s };
}

export type PonsStatus = "waiting" | "launching" | "launched" | "declined" | "failed";
export type PonsProposal = {
  id: string;
  agentId: string;
  agentName: string;
  agentAccount: Address;
  name: string;
  symbol: string;
  why: string;
  website?: string;
  at: number;
  status: PonsStatus;
  decidedAt?: number;
  /** What the creator chose when approving: Pons' creator tax (basis points) and buyback. */
  taxBps?: number;
  buyback?: boolean;
  launchId?: string;
  token?: Address;
  poolId?: Hex;
  tx?: Hex;
  error?: string;
  /** Set once the creator's Pons wallet sent this launch's fees to the agent (checked on chain). */
  feesToAgent?: Hex;
  /** The Pons wallet that sent them, where "send them back" returns them. */
  feesFrom?: Address;
};

// ---- What the creator signs ----------------------------------------------------------------------------------------

export type PonsAction = "view" | "disconnect" | `connect ${string}` | `approve ${string}` | `decline ${string}` | `fees ${string}` | `back ${string}`;
export const ponsMessage = (signer: string, action: PonsAction, at: number) => `Nomad: ${action} pons for ${signer.toLowerCase()} at ${at}`;
/** Connecting binds the signature to the key itself, so a signature seen in transit cannot connect another key. */
export const connectAction = (key: string): PonsAction => `connect ${keccak256(toHex(key.trim())).slice(0, 18)}`;
export const approveAction = (id: string, taxBps: number, buyback: boolean): PonsAction => `approve ${id} with ${taxBps} bps creator tax, buyback ${buyback ? "on" : "off"}`;
export const declineAction = (id: string): PonsAction => `decline ${id}`;
/** Recording that the creator sent one launch's fees to the agent, with the transaction that did it. */
export const feesAction = (id: string, tx: string): PonsAction => `fees ${id} ${tx.toLowerCase()}`;

/** Recording that the creator sent one launch's fees back from the agent to their Pons wallet. */
export const backAction = (id: string): PonsAction => `back ${id}`;

/** The agent setting, signed with ownerActionMessage like its other settings. */
export const PONS_ON_ACTION = "let it propose pons launches, each one approved by me";
export const PONS_STOP_ACTION = "stop it proposing pons launches";

export const KEY_RE = /^pons_live_[^\s"]{8,200}$/;
export const PROPOSAL_ID = /^pp_[a-z0-9]{10,24}$/;
