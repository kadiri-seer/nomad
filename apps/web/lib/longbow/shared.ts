/**
 * Longbow's USDG vault, for the account page and the server: its address (as Longbow's MCP server reports it, read
 * Dec 9, 2026) and the ERC-4626 functions Nomad uses.
 */
import { parseAbi, type Address } from "viem";

export const LONGBOW_USDG_VAULT: Address = "0x026df18fbd2A7639089D0a16293383ec687A5Ca1";

export const VAULT_ABI = parseAbi([
  "function asset() view returns (address)",
  "function balanceOf(address account) view returns (uint256)",
  "function convertToAssets(uint256 shares) view returns (uint256)",
  "function previewRedeem(uint256 shares) view returns (uint256)",
  "function maxWithdraw(address owner) view returns (uint256)",
  "function maxRedeem(address owner) view returns (uint256)",
  "function maxDeposit(address receiver) view returns (uint256)",
  "function deposit(uint256 assets, address receiver) returns (uint256)",
  "function withdraw(uint256 assets, address receiver, address owner) returns (uint256)",
  "function redeem(uint256 shares, address receiver, address owner) returns (uint256)"
]);


/**
 * Morpho Blue, where Longbow's markets settle (Morpho's address on its chains, Robinhood Chain among them). Nomad
 * reads every market back from it before a loan: a wrong address would fail those checks, and nothing would move.
 */
export const MORPHO: Address = "0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb";
const PARAMS = "(address loanToken, address collateralToken, address oracle, address irm, uint256 lltv)";
export const MORPHO_ABI = parseAbi([
  `function idToMarketParams(bytes32 id) view returns ${PARAMS}`,
  "function position(bytes32 id, address user) view returns (uint256 supplyShares, uint128 borrowShares, uint128 collateral)",
  "function market(bytes32 id) view returns (uint128 totalSupplyAssets, uint128 totalSupplyShares, uint128 totalBorrowAssets, uint128 totalBorrowShares, uint128 lastUpdate, uint128 fee)",
  `function supplyCollateral(${PARAMS} marketParams, uint256 assets, address onBehalf, bytes data)`,
  `function withdrawCollateral(${PARAMS} marketParams, uint256 assets, address onBehalf, address receiver)`,
  `function borrow(${PARAMS} marketParams, uint256 assets, uint256 shares, address onBehalf, address receiver) returns (uint256, uint256)`,
  `function repay(${PARAMS} marketParams, uint256 assets, uint256 shares, address onBehalf, bytes data) returns (uint256, uint256)`
]);
export const ORACLE_ABI = parseAbi(["function price() view returns (uint256)"]);

/** The most an agent may owe on Longbow at once, as its creator picks it, in USDG. */
export const BORROW_CAPS = [5, 10, 25, 50, 100] as const;
/** What a creator signs (as an owner action on the agent) to let it borrow on Longbow, or to stop it. */
export const borrowAction = (maxUsd: number) => `let it borrow on longbow up to ${maxUsd} usdg`;
export const BORROW_OFF = "stop it borrowing on longbow";
/** A loan is opened only this far from liquidation (collateral can fall by half), and repaid when it gets this close. */
export const HEALTH_AT_BORROW = 2;
export const HEALTH_TO_ACT = 1.5;
