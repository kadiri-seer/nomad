/**
 * `nomad openapi serve`: a small MCP server (stdio) that offers an API's operations as tools, from a copy of its
 * OpenAPI description on this computer. `nomad add` starts it through Nomad Guard, which checks every call first;
 * the key, when the API needs one, comes from the guard in NOMAD_OPENAPI_KEY and goes only to the API.
 */
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { NOMAD_VERSION } from "@nomad/core";
import { callOperation, chooseOperations, operationTool, parseSpecText, readSpec, type ApiOperation } from "@nomad/migration";

export async function openapiServe(o: { spec: string; only?: string[]; fetchImpl?: typeof fetch }): Promise<number> {
  const text = readFileSync(o.spec, "utf8");
  const spec = readSpec(parseSpecText(text), "file:", text);
  const ops = chooseOperations(spec, o.only);
  const byName = new Map<string, ApiOperation>(ops.map((op) => [op.name, op]));
  const key = process.env.NOMAD_OPENAPI_KEY?.trim() || null;
  const send = (m: unknown) => process.stdout.write(`${JSON.stringify(m)}\n`);
  const rl = createInterface({ input: process.stdin, terminal: false });
  const pending: Promise<unknown>[] = [];
  for await (const line of rl) {
    if (!line.trim()) continue;
    let m: { id?: number | string; method?: string; params?: { name?: string; arguments?: Record<string, unknown> } };
    try {
      m = JSON.parse(line);
    } catch {
      send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      continue;
    }
    if (m.id === undefined) continue; // notifications
    if (m.method === "initialize") send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: `${spec.title} (OpenAPI, via Nomad)`, version: NOMAD_VERSION } } });
    else if (m.method === "ping") send({ jsonrpc: "2.0", id: m.id, result: {} });
    else if (m.method === "tools/list") send({ jsonrpc: "2.0", id: m.id, result: { tools: ops.map(operationTool) } });
    else if (m.method === "tools/call") {
      const op = byName.get(String(m.params?.name ?? ""));
      if (!op) {
        send({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: "No such tool." }], isError: true } });
        continue;
      }
      const id = m.id;
      pending.push(
        callOperation(spec, op, m.params?.arguments ?? {}, key, o.fetchImpl).then((r) => send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: r.text }], ...(r.ok ? {} : { isError: true }) } }))
      );
    } else send({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "Method not found" } });
  }
  await Promise.all(pending);
  return 0;
}
