/**
 * `nomad openapi serve`: a small MCP server (stdio) that offers an API's operations as tools, from a copy of its
 * OpenAPI description on this computer. `nomad add` starts it through Nomad Guard, which checks every call first;
 * the key, when the API needs one, comes from the guard in NOMAD_OPENAPI_KEY and goes only to the API.
 */
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { NOMAD_VERSION } from "@nomad/core";
import { callOperation, chooseOperations, currentKey, operationTool, parseSpecText, readSpec, type ApiOperation } from "@nomad/migration";

export async function openapiServe(o: { spec: string; only?: string[]; keyId?: string; fetchImpl?: typeof fetch; input?: NodeJS.ReadableStream; write?: (s: string) => void }): Promise<number> {
  const text = readFileSync(o.spec, "utf8");
  const spec = readSpec(parseSpecText(text), "file:", text);
  const ops = chooseOperations(spec, o.only);
  const byName = new Map<string, ApiOperation>(ops.map((op) => [op.name, op]));
  // The key is read from Nomad's key store on every call, so `nomad add <id> --key` works without a restart, and an
  // OAuth access token is renewed with its refresh token when it runs out (or when the API answers 401, once).
  const envKey = process.env.NOMAD_OPENAPI_KEY?.trim() || null;
  const keyNow = async (force = false) => (o.keyId ? await currentKey(o.keyId, { force, fetchImpl: o.fetchImpl }) : { key: envKey, canRefresh: false as boolean, refreshed: false, error: undefined as string | undefined });
  const call = async (op: ApiOperation, args: Record<string, unknown>) => {
    const k = await keyNow();
    let r = await callOperation(spec, op, args, k.key ?? envKey, o.fetchImpl);
    if (r.status === 401 && k.canRefresh) {
      const again = await keyNow(true);
      if (again.refreshed) r = await callOperation(spec, op, args, again.key, o.fetchImpl);
      else if (again.error) return { ...r, text: `${r.text}\nNomad tried to renew the token, but ${again.error}. Set a new one with: npx thenomad add ${o.keyId} --key (no restart needed).` };
    }
    if (r.status === 401 && o.keyId) return { ...r, text: `${r.text}\nThe key or token was refused. Set a new one with: npx thenomad add ${o.keyId} --key (no restart needed).` };
    return r;
  };
  const send = (m: unknown) => (o.write ?? ((t: string) => process.stdout.write(t)))(`${JSON.stringify(m)}\n`);
  const rl = createInterface({ input: o.input ?? process.stdin, terminal: false });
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
        call(op, m.params?.arguments ?? {}).then((r) => send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: r.text }], ...(r.ok ? {} : { isError: true }) } }))
      );
    } else send({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "Method not found" } });
  }
  await Promise.all(pending);
  return 0;
}
