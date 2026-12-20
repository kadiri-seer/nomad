/**
 * A person's Coinbase connection, for one of their hosted agents to trade their Coinbase Advanced Trade portfolio.
 *
 * Coinbase's sign-in connection (OAuth) is open only to apps Coinbase has approved, so for now the person makes a
 * Coinbase API key themselves and pastes it on their account page. Nomad accepts it only if Coinbase says it can view
 * and trade and cannot move money in or out (no transfer permission), keeps it encrypted with a key made from the
 * runner's secret, never shows it again, and forgets it when the person disconnects. The key is limited to the one
 * portfolio it was made for; Coinbase's own spend limits and automatic stop apply to it as well.
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { concat, hexToBytes, keccak256, toHex, type Hex } from "viem";
import type { RedisLike } from "../redis";
import { CbError, coinbaseApi, type CbApi, type CbKey } from "./coinbase";

const K = {
  cred: (account: string) => `nomad:cb:cred:${account.toLowerCase()}`,
  linked: "nomad:cb:linked"
};

/** What Nomad keeps for one person, encrypted. */
type CbCredential = {
  key: CbKey;
  portfolioUuid: string | null;
  portfolioType: string | null;
  connectedAt: number;
  /** Set when Coinbase refused the key: they need to connect a new one. */
  broken?: boolean;
};
export type CbStatus = { linked: boolean; broken: boolean; portfolioType: string | null; connectedAt: number | null };

export class CbNotLinked extends Error {}

function keyOf(secret: Hex) {
  return Buffer.from(hexToBytes(keccak256(concat([secret, toHex("nomad-coinbase-keys")]))));
}
function seal(secret: Hex, value: unknown): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", keyOf(secret), iv);
  const body = Buffer.concat([c.update(JSON.stringify(value), "utf8"), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]).toString("base64");
}
function unseal<T>(secret: Hex, sealed: string): T | null {
  try {
    const raw = Buffer.from(sealed, "base64");
    const d = createDecipheriv("aes-256-gcm", keyOf(secret), raw.subarray(0, 12));
    d.setAuthTag(raw.subarray(12, 28));
    return JSON.parse(Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString("utf8")) as T;
  } catch {
    return null;
  }
}

type Deps = { redis: RedisLike; secret: Hex; fetchImpl?: typeof fetch; now?: () => number };

export function coinbaseAccounts(d: Deps) {
  const now = d.now ?? (() => Date.now());
  const api = (key: CbKey) => coinbaseApi(key, { fetch: d.fetchImpl, now });
  const read = async (account: string) => {
    const raw = (await d.redis.cmd(["GET", K.cred(account)])) as string | null;
    return raw ? unseal<CbCredential>(d.secret, raw) : null;
  };
  const write = (account: string, c: CbCredential) => d.redis.cmd(["SET", K.cred(account), seal(d.secret, c)]);

  return {
    /**
     * Checks the key with Coinbase and keeps it. Refused unless it can view and trade, and can't transfer.
     */
    async connect(account: string, key: CbKey): Promise<CbStatus> {
      let p: { can_view?: boolean; can_trade?: boolean; can_transfer?: boolean; portfolio_uuid?: string; portfolio_type?: string };
      try {
        p = await api(key).get("/api/v3/brokerage/key_permissions");
      } catch (e) {
        throw new Error(e instanceof CbError && e.status === 401 ? "Coinbase didn't accept that key. Check you copied the whole key name and private key, and that it is an ECDSA key." : (e as Error).message);
      }
      if (p.can_transfer) throw new Error("This key can move money in or out of Coinbase. Make a new key with View and Trade only, without Transfer, so an agent can never withdraw.");
      if (!p.can_trade) throw new Error("This key can't trade. Make a new key with the Trade permission.");
      if (!p.can_view) throw new Error("This key can't view balances. Make a new key with the View permission.");
      const c: CbCredential = { key, portfolioUuid: typeof p.portfolio_uuid === "string" ? p.portfolio_uuid : null, portfolioType: typeof p.portfolio_type === "string" ? p.portfolio_type : null, connectedAt: now() };
      await write(account, c);
      await d.redis.cmd(["SADD", K.linked, account.toLowerCase()]);
      return { linked: true, broken: false, portfolioType: c.portfolioType, connectedAt: c.connectedAt };
    },

    async status(account: string): Promise<CbStatus> {
      const c = await read(account);
      if (!c) return { linked: false, broken: false, portfolioType: null, connectedAt: null };
      return { linked: true, broken: !!c.broken, portfolioType: c.portfolioType, connectedAt: c.connectedAt };
    },

    /** The API for their key. A key Coinbase refuses is marked broken, so the page asks for a new one. */
    async api(account: string): Promise<CbApi> {
      const c = await read(account);
      if (!c) throw new CbNotLinked("Coinbase isn't connected.");
      if (c.broken) throw new CbNotLinked("Coinbase refused the key last time. Connect a new key on the account page.");
      const inner = api(c.key);
      const watch = async <T>(p: Promise<T>): Promise<T> => {
        try {
          return await p;
        } catch (e) {
          if (e instanceof CbError && e.status === 401) await write(account, { ...c, broken: true });
          throw e;
        }
      };
      return { get: (path, q) => watch(inner.get(path, q)), post: (path, b) => watch(inner.post(path, b)) };
    },

    async unlink(account: string) {
      await d.redis.cmd(["DEL", K.cred(account)]);
      await d.redis.cmd(["SREM", K.linked, account.toLowerCase()]);
    }
  };
}
export type CoinbaseAccounts = ReturnType<typeof coinbaseAccounts>;
