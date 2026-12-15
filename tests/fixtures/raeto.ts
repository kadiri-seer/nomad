import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * Raeto setups as Raeto documents them (raeto.cc/developers, read Dec 15, 2026): the hosted server
 * https://api.raeto.cc/mcp over Streamable HTTP, with a key in "Authorization: Bearer ..." as
 * `claude mcp add --transport http raeto https://api.raeto.cc/mcp --header "Authorization: Bearer YOUR_RAETO_KEY"`
 * writes it. Every key below is fake.
 */
function put(root: string, rel: string, content: string) {
  const p = join(root, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, content);
}

export const FAKE_RAETO_KEY = "rk_live_" + "8Hq3Zt6Vn1Lc9Xw4Pb7Ks2Md5Jf0Ry3Ga6Ue8Ti1Oz4";
export const FAKE_RAETO_SECRETS = [FAKE_RAETO_KEY];
export const RAETO_URL = "https://api.raeto.cc/mcp";

export function buildClaudeCodeRaeto(home: string) {
  const r = join(home, ".claude");
  put(r, "CLAUDE.md", "# Rules\n\n- Use raeto/auto:cheap for quick questions.\n");
  put(home, ".claude.json", JSON.stringify({ numStartups: 2, mcpServers: { raeto: { type: "http", url: RAETO_URL, headers: { Authorization: `Bearer ${FAKE_RAETO_KEY}` } } } }, null, 2));
  return r;
}
