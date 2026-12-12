/**
 * ERC-8004 agent identities ("passports") for Nomad's hosted agents: an ERC-721 id in the Identity Registry on
 * Robinhood Chain, owned by the agent's own wallet, pointing at a registration file Nomad serves (public facts only:
 * its name, its kind and where it lives, never its instructions or its moves). https://eips.ethereum.org/EIPS/eip-8004
 */
import { parseAbi, toFunctionSelector, type Address, type Hex } from "viem";

/** The Identity Registry on Robinhood Chain (4663), as Tokyo Futuro's Bureau reads it (bureau-contract.json). */
export const IDENTITY_REGISTRY: Address = "0x8004A169FB4a3325136EB29fA0ceB6D2e539a432";
export const CHAIN_ID = 4663;
export const AGENT_REGISTRY = `eip155:${CHAIN_ID}:${IDENTITY_REGISTRY}`;

export const IDENTITY_ABI = parseAbi([
  "function register(string agentURI) returns (uint256 agentId)",
  "function setAgentURI(uint256 agentId, string newURI)",
  "function ownerOf(uint256 tokenId) view returns (address)",
  "function tokenURI(uint256 tokenId) view returns (string)",
  "function getAgentWallet(uint256 agentId) view returns (address)",
  "event Registered(uint256 indexed agentId, string agentURI, address indexed owner)"
]);

/** What the runner's key may call on the registry: register the agent, and point its id at a new file later. */
export const REGISTRY_FUNCTIONS: Hex[] = [toFunctionSelector("register(string)"), toFunctionSelector("setAgentURI(uint256,string)")];

/** Where an agent's registration file lives (the id's agentURI). */
export const passportUrl = (nomadId: string) => `https://www.thenomad.website/api/passport/${nomadId}`;
/** Its id on the explorer. */
export const passportPage = (id: string) => `https://robinhoodchain.blockscout.com/token/${IDENTITY_REGISTRY}/instance/${id}`;

export const KIND_LABEL: Record<string, string> = { researcher: "a research agent", trader: "a trading agent", stocks: "a stock-token trading agent", blank: "an agent with its own instructions" };
