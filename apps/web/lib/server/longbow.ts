/**
 * Longbow, the lending protocol on Robinhood Chain (longbow.finance): its hosted MCP server, which reads markets,
 * positions and vaults and builds unsigned transactions (it holds no keys and cannot sign). Nomad's agents use its
 * read-only tools for research, and, when their creators turn it on, keep part of their idle USDG in a Longbow USDG
 * vault (an ERC-4626 vault, checked on chain before any deposit; see longbow-vault.ts).
 */
import { mcpClient, type McpTool } from "./mcp";

export const LONGBOW_MCP = "https://mcp.longbow.finance/mcp";
export const longbowClient = (fetchImpl?: typeof fetch) => mcpClient(LONGBOW_MCP, { fetchImpl, timeoutMs: 15_000 });

/** A tool that only reads, as Longbow marks it and as its name says (never a build, relay or sign tool). */
export const readsOnly = (t: McpTool) =>
  t.annotations?.readOnlyHint !== false && /^(list|get|search|find|describe|explain|quote|stats|health|info)[_a-z0-9]*$/i.test(t.name) && !/(build|prepare|relay|submit|sign|send|execute|tx|transaction)/i.test(t.name);
