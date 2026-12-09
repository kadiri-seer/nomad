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

