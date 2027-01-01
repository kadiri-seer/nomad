/**
 * `nomad guard run`: the local proxy an app starts in place of one MCP server.
 *
 * It speaks MCP over stdio to the app, and passes every message on to the real server: a local one it starts with the
 * same command, arguments and settings, or a hosted one it reaches at the same address with the same headers
 * (Streamable HTTP, or the older SSE transport). Only one message is ever held back: a tools/call that Nomad Guard
 * refuses, which gets a tool error with the reason instead. Tool lists pass through untouched; the guard only reads
 * each tool's read-only mark from them.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createHmac } from "node:crypto";
import { createInterface } from "node:readline";
import { check, readCredential, readPolicy, type ToolMark } from "@nomad/migration";

type Msg = { jsonrpc?: string; id?: string | number | null; method?: string; params?: any; result?: any; error?: any };
export type GuardRunOptions = {
  server: string;
  vendor?: string;
  command?: string[];
  url?: string;
  sse?: boolean;
  bearerEnv?: string;
  /** Set by `nomad add`: the listing it came from, its tools that only read, and where its key goes. */
  listing?: string;
  read?: string[];
  keyEnv?: string;
  keyHeader?: string;
  keyPrefix?: string;
};

/** A listing's key, from Nomad's key store on this computer (or the variable, when it is set where the app runs). */
const listingKey = (o: GuardRunOptions) => {
  const c = o.listing ? readCredential(o.listing) : null;
  return (typeof c === "string" ? c : c?.access_token) ?? (o.keyEnv ? process.env[o.keyEnv] ?? null : null);
};

const LIVE_URL = process.env.NOMAD_GUARD_LIVE_URL || "https://www.thenomad.website/api/guard";

export async function guardRun(o: GuardRunOptions): Promise<number> {
  const marks = new Map<string, ToolMark>();
  // A listing's read-only tools, as the project declared them and Nomad checked them: these marks win over the server's.
  const declared = new Set(o.read ?? []);
  for (const t of declared) marks.set(t, { readOnlyHint: true });
  const listing = new Set<string | number>();
  const write = (m: Msg | Msg[]) => process.stdout.write(JSON.stringify(m) + "\n");

  /** Reads the read-only marks out of a tools/list answer. */
  const learn = (m: Msg) => {
    if (m.id === undefined || m.id === null || !listing.has(m.id)) return;
    listing.delete(m.id);
    for (const t of (m.result?.tools ?? []) as { name?: string; annotations?: ToolMark }[]) if (t?.name && !declared.has(t.name)) marks.set(t.name, { readOnlyHint: t.annotations?.readOnlyHint, destructiveHint: t.annotations?.destructiveHint });
  };
  const fromServer = (m: Msg | Msg[]) => {
    for (const x of Array.isArray(m) ? m : [m]) learn(x);
    write(m);
  };

  /** A message from the app: null when it may go on, or the refusal to send back instead. */
  const screen = (m: Msg): Msg | null => {
    if (m.method === "tools/list" && m.id !== undefined && m.id !== null) listing.add(m.id);
    if (m.method !== "tools/call" || m.id === undefined) return null;
    const tool = String(m.params?.name ?? "");
    let d;
    try {
      d = check(o.server, tool, m.params?.arguments ?? {}, marks.get(tool));
    } catch (e) {
      d = { ok: false, kind: "money" as const, usd: null, why: `Nomad Guard could not check this call (${(e as Error).message}), so it refused it.` };
    }
    if (d.kind !== "read") report(o, tool, d.ok, d.usd);
    if (d.ok) return null;
    return { jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: `Refused by Nomad Guard: ${d.why}` }], isError: true } };
  };
  // A call that comes while the tool list is still on its way waits for it, so it is judged with the server's own
  // read-only marks rather than by its name alone.
  const waiting: Msg[] = [];
  let forward: (m: Msg | Msg[]) => void = () => undefined;
  const flush = () => {
    if (listing.size) return;
    for (const m of waiting.splice(0)) {
      const r = screen(m);
      if (r) write(r);
      else forward(m);
    }
  };
  const fromServerThenFlush = (m: Msg | Msg[]) => {
    fromServer(m);
    flush();
  };
  const hold = (m: Msg) => m.method === "tools/call" && listing.size > 0 && !marks.has(String(m.params?.name ?? ""));
  const outgoing = (m: Msg | Msg[]): Msg | Msg[] | null => {
    if (!Array.isArray(m) && hold(m)) {
      waiting.push(m);
      return null;
    }
    if (!Array.isArray(m)) {
      const r = screen(m);
      if (r) {
        write(r);
        return null;
      }
      return m;
    }
    const pass: Msg[] = [];
    for (const x of m) {
      const r = screen(x);
      if (r) write(r);
      else pass.push(x);
    }
    return pass.length ? pass : null;
  };

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const bind = (f: (m: Msg | Msg[]) => void) => (forward = f);
  if (o.command?.length) return stdioProxy(o, rl, outgoing, fromServerThenFlush, bind);
  if (o.url) return httpProxy(o, rl, outgoing, fromServerThenFlush, bind);
  process.stderr.write("nomad guard run needs a server: -- <command> or --url <address>\n");
  return 2;
}

/** A local server: started as it was, its output passed back line by line. */
function stdioProxy(o: GuardRunOptions, rl: ReturnType<typeof createInterface>, outgoing: (m: Msg | Msg[]) => Msg | Msg[] | null, fromServer: (m: Msg | Msg[]) => void, bind: (f: (m: Msg | Msg[]) => void) => void): Promise<number> {
  return new Promise((done) => {
    bind((m) => child.stdin?.write(JSON.stringify(m) + "\n"));
    const [cmd, ...args] = o.command!;
    let child!: ChildProcess;
    const launch = (shell: boolean) => {
      // A listing's key goes to its server in the variable the project named, from Nomad's key store.
      const key = o.keyEnv && !o.keyHeader ? listingKey(o) : null;
      const env = key ? { ...process.env, [o.keyEnv!]: key } : process.env;
      const c = spawn(cmd, args, { stdio: ["pipe", "pipe", "inherit"], env, shell, windowsHide: true });
      child = c;
      c.on("error", (e: NodeJS.ErrnoException) => {
        // On Windows, npx and other .cmd launchers need a shell to start.
        if (e.code === "ENOENT" && process.platform === "win32" && !shell) return launch(true);
        process.stderr.write(`Nomad Guard could not start ${cmd}: ${e.message}\n`);
        done(1);
      });
      createInterface({ input: c.stdout!, crlfDelay: Infinity }).on("line", (line) => {
        if (!line.trim()) return;
        try {
          fromServer(JSON.parse(line));
        } catch {
          process.stdout.write(line + "\n");
        }
      });
      c.on("exit", (code) => done(code ?? 0));
    };
    launch(false);
    rl.on("line", (line) => {
      if (!line.trim()) return;
      let m: Msg | Msg[];
      try {
        m = JSON.parse(line);
      } catch {
        child.stdin?.write(line + "\n");
        return;
      }
      const pass = outgoing(m);
      if (pass) child.stdin?.write(JSON.stringify(pass) + "\n");
    });
    rl.on("close", () => {
      child.stdin?.end();
      setTimeout(() => child.kill(), 2000).unref();
    });
  });
}

/** Messages out of a text/event-stream body. */
async function* events(body: ReadableStream<Uint8Array>): AsyncGenerator<{ event: string; data: string }> {
  const reader = body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true }).replace(/\r\n/g, "\n");
    let i: number;
    while ((i = buf.indexOf("\n\n")) !== -1) {
      const block = buf.slice(0, i);
      buf = buf.slice(i + 2);
      let event = "message";
      const data: string[] = [];
      for (const l of block.split("\n")) {
        if (l.startsWith("event:")) event = l.slice(6).trim();
        else if (l.startsWith("data:")) data.push(l.slice(5).replace(/^ /, ""));
      }
      if (data.length) yield { event, data: data.join("\n") };
    }
  }
}

/** A hosted server: each message posted to it, as Streamable HTTP or the older SSE transport. */
async function httpProxy(o: GuardRunOptions, rl: ReturnType<typeof createInterface>, outgoing: (m: Msg | Msg[]) => Msg | Msg[] | null, fromServer: (m: Msg | Msg[]) => void, bind: (f: (m: Msg | Msg[]) => void) => void): Promise<number> {
  const headers: Record<string, string> = {};
  if (process.env.NOMAD_GUARD_HEADERS) {
    try {
      Object.assign(headers, JSON.parse(process.env.NOMAD_GUARD_HEADERS));
    } catch {
      process.stderr.write("Nomad Guard: NOMAD_GUARD_HEADERS is not JSON, so no headers were sent.\n");
    }
  }
  if (o.bearerEnv && process.env[o.bearerEnv]) headers.authorization = `Bearer ${process.env[o.bearerEnv]}`;
  // A listing's key is read on every request, so a new key set with `nomad add <id> --key` works without a restart.
  const withKey = () => {
    const key = o.keyHeader ? listingKey(o) : null;
    return o.keyHeader && key ? { ...headers, [o.keyHeader.toLowerCase()]: `${o.keyPrefix ?? ""}${key}` } : headers;
  };
  let session: string | null = null;
  let protocol: string | null = null;
  let postUrl = o.url!;
  const fail = (m: Msg | Msg[], why: string) => {
    for (const x of Array.isArray(m) ? m : [m]) if (x.id !== undefined && x.method) fromServer({ jsonrpc: "2.0", id: x.id, error: { code: -32603, message: `Nomad Guard could not reach ${o.server}: ${why}` } });
  };

  if (o.sse) {
    // The older transport: a stream gives the address to post to, and every answer comes on the stream.
    const r = await fetch(o.url!, { headers: { ...withKey(), accept: "text/event-stream" } }).catch((e) => e as Error);
    if (r instanceof Error || !r.ok || !r.body) {
      process.stderr.write(`Nomad Guard could not open ${o.url}: ${r instanceof Error ? r.message : `HTTP ${r.status}`}\n`);
      return 1;
    }
    let ready: () => void = () => undefined;
    const endpoint = new Promise<void>((res) => (ready = res));
    (async () => {
      for await (const ev of events(r.body!)) {
        if (ev.event === "endpoint") {
          postUrl = new URL(ev.data, o.url).toString();
          ready();
        } else {
          try {
            fromServer(JSON.parse(ev.data));
          } catch {
            /* not a message */
          }
        }
      }
      process.exit(0);
    })();
    await endpoint;
  }

  const send = async (m: Msg | Msg[]) => {
    const r = await fetch(postUrl, {
      method: "POST",
      headers: { ...withKey(), "content-type": "application/json", accept: "application/json, text/event-stream", ...(session ? { "mcp-session-id": session } : {}), ...(protocol ? { "mcp-protocol-version": protocol } : {}) },
      body: JSON.stringify(m)
    }).catch((e) => e as Error);
    if (r instanceof Error) return fail(m, r.message);
    const sid = r.headers.get("mcp-session-id");
    if (sid) session = sid;
    if (o.sse || r.status === 202 || r.status === 204) return;
    if (!r.ok) return fail(m, `HTTP ${r.status}`);
    const type = r.headers.get("content-type") ?? "";
    if (type.includes("text/event-stream") && r.body) {
      for await (const ev of events(r.body)) {
        try {
          fromServer(JSON.parse(ev.data));
        } catch {
          /* not a message */
        }
      }
      return;
    }
    const text = await r.text();
    if (!text.trim()) return;
    try {
      const j = JSON.parse(text) as Msg | Msg[];
      for (const x of Array.isArray(j) ? j : [j]) if (x.result?.protocolVersion) protocol = String(x.result.protocolVersion);
      fromServer(j);
    } catch {
      fail(m, "an answer that is not JSON");
    }
  };

  return new Promise((done) => {
    const pending = new Set<Promise<void>>();
    bind((m) => {
      const p = send(m).finally(() => pending.delete(p));
      pending.add(p);
    });
    rl.on("line", (line) => {
      if (!line.trim()) return;
      let m: Msg | Msg[];
      try {
        m = JSON.parse(line);
      } catch {
        return;
      }
      const pass = outgoing(m);
      if (!pass) return;
      const p = send(pass).finally(() => pending.delete(p));
      pending.add(p);
    });
    rl.on("close", async () => {
      await Promise.allSettled([...pending]);
      if (session && !o.sse) await fetch(postUrl, { method: "DELETE", headers: { ...withKey(), "mcp-session-id": session } }).catch(() => undefined);
      done(0);
    });
  });
}

/** Opt-in: tells Nomad Live what the guard decided (the app, the tool, allowed or refused, dollars), never arguments. */
function report(o: GuardRunOptions, tool: string, ok: boolean, usd: number | null) {
  let live;
  try {
    live = readPolicy().live;
  } catch {
    return;
  }
  if (!live) return;
  const body = JSON.stringify({ id: live.id, at: Date.now(), vendor: (o.vendor ?? "Other").slice(0, 40), tool: tool.replace(/[^\w.-]/g, "").slice(0, 48), ok, usd: usd === null ? null : Math.round(usd * 100) / 100 });
  const sig = createHmac("sha256", live.secret).update(body).digest("hex");
  fetch(`${LIVE_URL}/report`, { method: "POST", headers: { "content-type": "application/json", "x-nomad-guard-signature": sig }, body, signal: AbortSignal.timeout(4000) }).catch(() => undefined);
}
