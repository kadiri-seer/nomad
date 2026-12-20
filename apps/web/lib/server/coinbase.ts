/**
 * Coinbase Advanced Trade's REST API with a creator's own API key (docs.cdp.coinbase.com, read Dec 20, 2026).
 *
 * Each request carries a fresh JWT signed with the key: ES256 (ECDSA P-256; Coinbase App APIs don't take Ed25519
 * keys), header kid = the key's name and a random nonce, claims sub = the key's name, iss "cdp", nbf now, exp two
 * minutes later, and uri "<METHOD> api.coinbase.com<path>" (no query). The key never leaves Nomad's server.
 */
import { createPrivateKey, randomBytes, sign, type KeyObject } from "node:crypto";

export const CB_HOST = "api.coinbase.com";
export type CbKey = { name: string; privateKey: string };

export class CbError extends Error {
  constructor(
    message: string,
    readonly status: number
  ) {
    super(message);
  }
}

/** A key as the creator pastes it: Coinbase's downloaded key file, or its name and private key separately. */
export function parseKey(input: { file?: unknown; name?: unknown; privateKey?: unknown }): CbKey {
  let name = typeof input.name === "string" ? input.name.trim() : "";
  let pem = typeof input.privateKey === "string" ? input.privateKey : "";
  if (typeof input.file === "string" && input.file.trim()) {
    let j: Record<string, unknown>;
    try {
      j = JSON.parse(input.file);
    } catch {
      throw new Error("That isn't Coinbase's key file. Paste the whole file, or the key name and private key separately.");
    }
    name = String(j.name ?? j.id ?? "").trim();
    pem = String(j.privateKey ?? j.private_key ?? "");
  }
  pem = pem.replace(/\\n/g, "\n").trim();
  if (!/^(organizations\/[0-9a-f-]{8,64}\/apiKeys\/[0-9a-f-]{8,64}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.test(name)) throw new Error("The key name should look like organizations/.../apiKeys/....");
  if (!/^-----BEGIN (EC )?PRIVATE KEY-----[\s\S]+-----END (EC )?PRIVATE KEY-----$/.test(pem)) throw new Error("The private key should start with -----BEGIN EC PRIVATE KEY-----. Make an ECDSA key: Coinbase's trading API doesn't take Ed25519 keys.");
  let k: KeyObject;
  try {
    k = createPrivateKey(pem);
  } catch {
    throw new Error("That private key couldn't be read. Copy it again, with its BEGIN and END lines.");
  }
  if (k.asymmetricKeyType !== "ec" || k.asymmetricKeyDetails?.namedCurve !== "prime256v1") throw new Error("That is not an ECDSA (P-256) key. Make the key with the ECDSA signature algorithm.");
  return { name, privateKey: `${pem}\n` };
}

const b64url = (b: Buffer | string) => Buffer.from(b).toString("base64url");

/** The JWT for one request. */
export function cbJwt(key: CbKey, method: string, path: string, nowSec: number): string {
  const header = { alg: "ES256", kid: key.name, nonce: randomBytes(16).toString("hex"), typ: "JWT" };
  const claims = { sub: key.name, iss: "cdp", nbf: nowSec, exp: nowSec + 120, uri: `${method.toUpperCase()} ${CB_HOST}${path.split("?")[0]}` };
  const data = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(claims))}`;
  const sig = sign("sha256", Buffer.from(data), { key: createPrivateKey(key.privateKey), dsaEncoding: "ieee-p1363" });
  return `${data}.${b64url(sig)}`;
}

export type CbApi = {
  get<T = any>(path: string, query?: Record<string, string | number | undefined>): Promise<T>;
  post<T = any>(path: string, body: unknown): Promise<T>;
};

export function coinbaseApi(key: CbKey, d: { fetch?: typeof fetch; now?: () => number } = {}): CbApi {
  const f = d.fetch ?? fetch;
  const now = d.now ?? Date.now;
  const call = async (method: "GET" | "POST", path: string, body?: unknown) => {
    const r = await f(`https://${CB_HOST}${path}`, {
      method,
      headers: { authorization: `Bearer ${cbJwt(key, method, path, Math.floor(now() / 1000))}`, accept: "application/json", ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(20_000)
    });
    const text = await r.text();
    let j: any = null;
    try {
      j = JSON.parse(text);
    } catch {
      j = null;
    }
    if (!r.ok) {
      const why = String(j?.message ?? j?.error_details ?? j?.error ?? text.slice(0, 120)).replace(/\s+/g, " ").slice(0, 200);
      throw new CbError(r.status === 401 ? "Coinbase refused the key (it may have been deleted or lost its permission)." : `Coinbase answered ${r.status}: ${why}`, r.status);
    }
    return j;
  };
  return {
    get: (path, query) => {
      const q = query ? new URLSearchParams(Object.entries(query).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)])).toString() : "";
      return call("GET", q ? `${path}?${q}` : path);
    },
    post: (path, body) => call("POST", path, body)
  };
}
