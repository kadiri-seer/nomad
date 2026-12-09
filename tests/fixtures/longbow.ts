import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * A Longbow setup as Longbow documents it (longbow.finance/autopilot/mcp, read Dec 9, 2026): the hosted, keyless
 * server https://mcp.longbow.finance/mcp, with Nomad's `longbow` information skill.
 */

function put(root: string, rel: string, content: string) {
  const p = join(root, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, content);
}

export const LONGBOW_URL = "https://mcp.longbow.finance/mcp";
export const LONGBOW_SKILL = readFileSync(join(__dirname, "../../apps/web/public/skills/longbow/SKILL.md"), "utf8");

/** Claude Code: Longbow's hosted server and the information skill. */
export function buildClaudeCodeLongbow(home: string) {
  const r = join(home, ".claude");
  put(r, "CLAUDE.md", "# Preferences\n\n- Explain Longbow's rates before anything else.\n");
  put(r, "skills/longbow/SKILL.md", LONGBOW_SKILL);
  put(home, ".claude.json", JSON.stringify({ mcpServers: { longbow: { type: "http", url: LONGBOW_URL } } }, null, 2));
  return r;
}
