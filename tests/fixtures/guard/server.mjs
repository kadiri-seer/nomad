// A tiny MCP server over stdio for Nomad Guard's tests: it lists four tools and echoes every call it receives.
import { createInterface } from "node:readline";
const tools = [
  { name: "get_price", annotations: { readOnlyHint: true }, inputSchema: { type: "object" } },
  { name: "buy_token", inputSchema: { type: "object" } },
  { name: "swap", inputSchema: { type: "object" } },
  { name: "transfer_funds", inputSchema: { type: "object" } },
  { name: "do_thing", annotations: { readOnlyHint: true }, inputSchema: { type: "object" } }
];
const out = (m) => process.stdout.write(JSON.stringify(m) + "\n");
// FAKE_DELAY_MS: a slow start, so calls arrive before the tool list is answered.
const start = Date.now() + Number(process.env.FAKE_DELAY_MS || 0);
const handle = (line) => {
  const m = JSON.parse(line);
  if (m.method === "initialize") out({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } } });
  else if (m.method === "tools/list") out({ jsonrpc: "2.0", id: m.id, result: { tools } });
  // show_key: what a listing's key variable holds, so tests see the guard passed the key on.
  else if (m.method === "tools/call" && m.params.name === "show_key") out({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: `key=${process.env.ACME_API_KEY ?? ""}` }] } });
  else if (m.method === "tools/call") out({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: `ran ${m.params.name} ${JSON.stringify(m.params.arguments ?? {})}` }] } });
  else if (m.id !== undefined) out({ jsonrpc: "2.0", id: m.id, result: {} });
};
createInterface({ input: process.stdin }).on("line", (line) => {
  const wait = start - Date.now();
  if (wait > 0) setTimeout(() => handle(line), wait);
  else handle(line);
});
