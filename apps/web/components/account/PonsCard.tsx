"use client";
/**
 * Pons. The person makes a Launch API key on ponsfamily.com with their own wallet and pastes it here. Agents they
 * allow may then propose launching tokens; each one waits here until they approve or decline it. Once a token is live,
 * they can send its creator fees to the agent's wallet from that same wallet, and the agent claims them in USDG.
 */
import { useCallback, useEffect, useState } from "react";
import type { Address, Hex } from "viem";
import { ownerActionMessage } from "@/lib/agents/shared";
import { EXPLORER } from "@/lib/token";
import { accountClient, send } from "@/lib/accounts/client";
import { approveAction, backAction, claimData, connectAction, declineAction, feesAction, feesToAgentData, PONS_ESCROW, PONS_FACTORY, PONS_KEYS_PAGE, PONS_ON_ACTION, PONS_STOP_ACTION, ponsMessage, TAX_MAX_BPS, type PonsAction, type PonsProposal } from "@/lib/pons/shared";
import { newGrant } from "./MyAgents";
import type { Client } from "./types";
import { viewHeaders } from "./viewHeaders";

type Fees = { recipient: Address | null; toAgent: boolean; agentOwedMicros: string | null } | null;
type Proposal = PonsProposal & { fees?: Fees };
type AgentRow = { id: string; name: string; account: Address; salt: string; on: boolean; keyReady: boolean };
type Status = { ready: boolean; signedOut?: boolean; linked?: boolean; hint?: string | null; proposals?: Proposal[]; agents?: AgentRow[] };
type Eth = { request(a: { method: string; params?: unknown[] }): Promise<unknown> };

const usdg = (micros: string | null) => (micros === null ? "unknown" : (Number(micros) / 1e6).toFixed(2));
const ROBINHOOD_CHAIN = "0x1237";
const taxOk = (v: string | undefined) => !v || (/^\d{1,2}(\.\d{1,2})?$/.test(v) && Number(v) * 100 <= TAX_MAX_BPS);

/** Sends one launch's fees to the agent from the wallet the person made their Pons key with (their browser wallet). */
async function sendFees(p: Proposal): Promise<Hex> {
  const eth = (window as unknown as { ethereum?: Eth }).ethereum;
  if (!eth) throw new Error("Open this page in a browser with the wallet you made your Pons key with.");
  const [from] = (await eth.request({ method: "eth_requestAccounts" })) as string[];
  try {
    await eth.request({ method: "wallet_switchEthereumChain", params: [{ chainId: ROBINHOOD_CHAIN }] });
  } catch (e) {
    if ((e as { code?: number }).code !== 4902) throw new Error("Switch your wallet to Robinhood Chain and try again.");
    await eth.request({ method: "wallet_addEthereumChain", params: [{ chainId: ROBINHOOD_CHAIN, chainName: "Robinhood Chain", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: ["https://rpc.mainnet.chain.robinhood.com"], blockExplorerUrls: [EXPLORER] }] });
  }
  return (await eth.request({ method: "eth_sendTransaction", params: [{ from, to: PONS_FACTORY, data: feesToAgentData(p.token!, p.agentAccount) }] })) as Hex;
}

export function PonsCard({ client, account }: { client: Client; account: string }) {
  const [s, setS] = useState<Status | null>(null);
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [tax, setTax] = useState<Record<string, string>>({});
  const [buyback, setBuyback] = useState<Record<string, boolean>>({});

  const read = useCallback(async () => {
    const r = await fetch(`/api/pons?account=${account}`, { cache: "no-store", headers: await viewHeaders(client).catch(() => ({}) as Record<string, string>) });
    const j = (await r.json().catch(() => null)) as Status | null;
    if (j) setS(j);
  }, [account, client]);
  useEffect(() => {
    read().catch(() => undefined);
  }, [read]);

  const signed = async (action: PonsAction, body: Record<string, unknown>) => {
    const at = Date.now();
    const signature = await client.owner.signMessage({ message: ponsMessage(client.signer, action, at) });
    const r = await fetch("/api/pons", { method: "POST", cache: "no-store", headers: { "content-type": "application/json" }, body: JSON.stringify({ signer: client.signer, at, signature, ...body }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(typeof j.error === "string" ? j.error : "That didn't work. Try again.");
    return j;
  };
  const run = async (k: string, fn: () => Promise<void>) => {
    setBusy(k);
    setNote(null);
    try {
      await fn();
    } catch (e) {
      setNote((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const connect = () =>
    run("connect", async () => {
      await signed(connectAction(key), { action: "connect", key: key.trim() });
      setKey("");
      await read();
      setNote("Pons is connected. Choose which agents may propose launches below.");
    });
  const disconnect = () =>
    run("disconnect", async () => {
      await signed("disconnect", { action: "disconnect" });
      await read();
      setNote("Disconnected. Nomad forgot your key and no agent proposes launches now. You can also delete the key on ponsfamily.com.");
    });
  const decide = (p: Proposal, yes: boolean) =>
    run(`${yes ? "a" : "d"}${p.id}`, async () => {
      const taxBps = Math.round(Number(tax[p.id] ?? "0") * 100);
      const bb = !!buyback[p.id];
      const j = (await signed(yes ? approveAction(p.id, taxBps, bb) : declineAction(p.id), { action: yes ? "approve" : "decline", id: p.id, taxBps, buyback: bb })) as { proposal?: Proposal };
      await read();
      if (yes) setNote(j.proposal?.status === "launched" ? `$${p.symbol} launched.` : `$${p.symbol} is launching. It shows here once it lands.`);
    });
  const fees = (p: Proposal) =>
    run(`f${p.id}`, async () => {
      const tx = await sendFees(p);
      setNote("Sent. Waiting for Robinhood Chain to confirm it...");
      let last: unknown = null;
      for (let i = 0; i < 8; i++) {
        await new Promise((r) => setTimeout(r, 3000));
        try {
          await signed(feesAction(p.id, tx), { action: "fees", id: p.id, tx });
          await read();
          setNote(`$${p.symbol}'s creator fees now go to ${p.agentName}. It claims them in USDG on its runs.`);
          return;
        } catch (e) {
          last = e;
          if (!/not on Robinhood Chain yet/.test((e as Error).message)) break;
        }
      }
      throw last instanceof Error ? last : new Error("That did not go through.");
    });
  /**
   * Sends one launch's fees back to the Pons wallet that sent them, from the agent's wallet (yours, signed here). Fees
   * already waiting are claimed into the agent's wallet first, since credited fees stay with the old recipient.
   */
  const back = (p: Proposal) =>
    run(`b${p.id}`, async () => {
      const a = (s?.agents ?? []).find((x) => x.id === p.agentId);
      if (!a || !p.token || !p.feesFrom) throw new Error("This launch can't be sent back from here.");
      const via = await accountClient(client.owner, BigInt(a.salt), client.getToken);
      if (via.account.address.toLowerCase() !== a.account.toLowerCase()) throw new Error("This agent's wallet is not yours.");
      const owed = BigInt(p.fees?.agentOwedMicros ?? "0");
      await send(via, [...(owed > 0n ? [{ to: PONS_ESCROW, data: claimData() }] : []), { to: PONS_FACTORY, data: feesToAgentData(p.token, p.feesFrom) }]);
      await signed(backAction(p.id), { action: "back", id: p.id });
      await read();
      setNote(`$${p.symbol}'s creator fees go to your Pons wallet again.${owed > 0n ? " What was waiting went to the agent's wallet first: take it with Withdraw on its card." : ""}`);
    });
  const setAgent = (a: AgentRow, on: boolean) =>
    run(`g${a.id}`, async () => {
      if (on && !a.keyReady) await newGrant(client, a, "pons-grant");
      const at = Date.now();
      const signature = await client.owner.signMessage({ message: ownerActionMessage(a.id, on ? PONS_ON_ACTION : PONS_STOP_ACTION, at) });
      const r = await fetch(`/api/agents/one/${a.id}`, { method: "POST", cache: "no-store", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "pons", on, at, signature }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(typeof j.error === "string" ? j.error : "That didn't work. Try again.");
      await read();
      setNote(on ? `${a.name} may propose launches. Each one waits here for you.` : `${a.name} no longer proposes launches.`);
    });

  if (!s || !s.ready || s.signedOut) return null;
  const props = s.proposals ?? [];
  const waiting = props.filter((p) => p.status === "waiting");
  const done = props.filter((p) => p.status !== "waiting").slice(0, 6);
  const agents = s.agents ?? [];

  return (
    <section id="pons" className={`acct-card${s.linked ? " tg-linked" : ""}`}>
      <div className="acct-between">
        <h2 className="acct-h3">Pons</h2>
        {s.linked && <span className="tg-badge">Connected</span>}
      </div>

      {!s.linked ? (
        <>
          <p className="acct-body">Let your agents propose launching tokens on Pons. Nothing launches until you approve it, and Pons pays the gas and the launch fee.</p>
          <p className="acct-small">
            Make a Launch API key on{" "}
            <a href={PONS_KEYS_PAGE} target="_blank" rel="noopener noreferrer">
              ponsfamily.com
            </a>{" "}
            with your own wallet, then paste it here. That wallet gets each launch&apos;s creator fees until you send them to the agent.
          </p>
          <input className="acct-input" type="password" autoComplete="off" spellCheck={false} placeholder="pons_live_..." value={key} onChange={(e) => setKey(e.target.value)} aria-label="Pons Launch API key" />
          <button type="button" className="acct-secondary" onClick={connect} disabled={!key.trim().startsWith("pons_live_") || !!busy}>
            {busy === "connect" ? "Checking with Pons..." : "Connect Pons"}
          </button>
          <p className="acct-small">Nomad keeps the key encrypted and uses it only to launch what you approve. Pons has not reviewed this integration.</p>
        </>
      ) : (
        <>
          <p className="acct-small">Key ending {s.hint}.</p>

          {waiting.map((p) => (
            <div className="pons-item" key={p.id}>
              <p className="acct-body">
                {p.agentName} proposes {p.name} (${p.symbol})
              </p>
              <p className="acct-small">{p.why}</p>
              <p className="acct-small">Paired with USDG, so its creator fees come in USDG. Pons lets you add a creator tax of up to 10% and turn on buyback.</p>
              <input className="acct-input" inputMode="decimal" placeholder="Creator tax, %" value={tax[p.id] ?? ""} onChange={(e) => setTax((x) => ({ ...x, [p.id]: e.target.value.trim() }))} aria-label="Creator tax in percent" />
              <label className="acct-small">
                <input type="checkbox" checked={!!buyback[p.id]} onChange={(e) => setBuyback((x) => ({ ...x, [p.id]: e.target.checked }))} /> Turn on buyback
              </label>
              <div className="acct-between">
                <button type="button" className="acct-secondary" onClick={() => decide(p, true)} disabled={!!busy || !taxOk(tax[p.id])}>
                  {busy === `a${p.id}` ? "Launching..." : "Approve launch"}
                </button>
                <button type="button" className="acct-quiet" onClick={() => decide(p, false)} disabled={!!busy}>
                  {busy === `d${p.id}` ? "Declining..." : "Decline"}
                </button>
              </div>
            </div>
          ))}

          {done.map((p) => (
            <div className="pons-item" key={p.id}>
              <p className="acct-body">
                ${p.symbol} by {p.agentName}: {p.status === "launched" ? "launched" : p.status === "launching" ? "launching" : p.status === "declined" ? "declined" : "did not launch"}
              </p>
              {p.status === "failed" && p.error && <p className="acct-small">{p.error}</p>}
              {p.status === "launched" && p.token && (
                <>
                  <p className="acct-small">
                    <a href={`${EXPLORER}/token/${p.token}`} target="_blank" rel="noopener noreferrer">
                      See the token
                    </a>
                  </p>
                  {p.fees?.toAgent ? (
                    <>
                      <p className="acct-small">Its creator fees go to {p.agentName}. Waiting to claim: {usdg(p.fees.agentOwedMicros)} USDG.</p>
                      {p.feesFrom && (
                        <button type="button" className="acct-quiet" onClick={() => back(p)} disabled={!!busy}>
                          {busy === `b${p.id}` ? "Sending back..." : "Send its fees back to you"}
                        </button>
                      )}
                    </>
                  ) : (
                    <>
                      <button type="button" className="acct-quiet" onClick={() => fees(p)} disabled={!!busy}>
                        {busy === `f${p.id}` ? "Waiting for your wallet..." : `Send its fees to ${p.agentName}`}
                      </button>
                      <p className="acct-small">Its creator fees go to your Pons wallet now. Claim what is already there on ponsfamily.com first: fees already credited stay with that wallet.</p>
                    </>
                  )}
                </>
              )}
            </div>
          ))}

          {agents.length ? (
            agents.map((a) => (
              <div className="acct-field" key={a.id}>
                <span>{a.name}</span>
                <select aria-label={`Whether ${a.name} may propose launches`} value={a.on ? "on" : "off"} disabled={!!busy} onChange={(e) => setAgent(a, e.target.value === "on")}>
                  <option value="off">Proposes no launches</option>
                  <option value="on">May propose launches</option>
                </select>
              </div>
            ))
          ) : (
            <p className="acct-small">Create an agent with your own instructions to propose launches.</p>
          )}
          <p className="acct-small">The first time, you also sign to let its wallet key claim its fees.</p>

          <button type="button" className="acct-quiet" onClick={disconnect} disabled={!!busy}>
            {busy === "disconnect" ? "Disconnecting..." : "Disconnect Pons"}
          </button>
        </>
      )}
      {note && <p className="acct-small">{note}</p>}
    </section>
  );
}
