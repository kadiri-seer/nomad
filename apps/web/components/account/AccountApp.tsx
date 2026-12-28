"use client";

/**
 * Nomad accounts: sign in with Google, hold $NOMAD and USDG, create agents and add credits. Each money action is shown
 * on a confirm sheet first (what it costs in $NOMAD, where it goes) and sent as one operation from the person's smart
 * account, gas paid through NomadPaymaster. Mirrors the "Nomad agents: home and create agent" design.
 */
import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";
import { PrivyProvider, usePrivy, useWallets } from "@privy-io/react-auth";
import { formatUnits, parseAbi, parseUnits, type Address } from "viem";
import { MIN_TOPUP_USDG, PRIVY_APP_ID, PAYMASTER, NOMAD, USDG } from "@/lib/accounts/chain";
import { AGENTS_CONTRACT } from "@/lib/economy";
import { AGENT_FEE_BURN_BPS, AGENT_FEE_USD, DEFAULT_RESEARCH, DEFAULT_RUN_EVERY_HOURS, DEFAULT_STOCKS, MAX_STOCK_GAP_PCT, registerMessage, everyLabel, runEveryOptions, STOCK_STOP_LOSS_PCT, STOCK_TAKE_PROFIT_PCT, STOCKS_NOTICE, type Template } from "@/lib/agents/shared";
import { grantSession, newSalt } from "@/lib/agents/wallet";
import { betaMessage, CREATE_BETA_ONLY } from "@/lib/agents/beta";
import { MyAgents } from "./MyAgents";
import { BountyReview } from "./BountyReview";
import { BountySponsor } from "./BountySponsor";
import { BountyEntries } from "./BountyEntries";
import { TelegramCard } from "./TelegramCard";
import { FeedbackCard } from "./FeedbackCard";
import { StatsCard } from "./StatsCard";
import { HyperliquidCard } from "./HyperliquidCard";
import { PolymarketCard } from "./PolymarketCard";
import { RobinhoodCard } from "./RobinhoodCard";
import { CoinbaseCard } from "./CoinbaseCard";
import { BinanceCard } from "./BinanceCard";
import { IbkrCard } from "./IbkrCard";
import { PublicCard } from "./PublicCard";
import { PonsCard } from "./PonsCard";
import { LiquidCard } from "./LiquidCard";
import { RaetoCard } from "./RaetoCard";
import { CopyButton } from "../CopyButton";
import { Sheet } from "./Sheet";
import { clearSnapshot, readSnapshot, writeSnapshot } from "./snapshot";
import { Mark } from "@/components/Logo";
import {
  accountClient,
  agentPackage,
  balances,
  buyNomadCalls,
  fmtNomad,
  fmtUsdg,
  feeCalls,
  mintBurnBps,
  mintCalls,
  mintFee,
  nomadForUsd,
  ownerFromProvider,
  publicClient,
  robinhood,
  send,
  stoaQuote,
  topUpNomadCalls,
  topUpUsdgCalls,
  type Call,
  type Holding
} from "@/lib/accounts/client";
import { OtherTokens, otherHoldings, SendSheet } from "./Wallet";

import type { Client, Confirm } from "./types";

export function AccountApp({ placeholder, autoLogin = false }: { placeholder?: React.ReactNode; autoLogin?: boolean } = {}) {
  // Opens only once the paymaster is live too: without it, funds sent to an account could not be moved without ETH.
  if (!PRIVY_APP_ID || !PAYMASTER) {
    return (
      <main id="main" className="acct-wrap">
        <div className="acct-card">
          <p className="label">Nomad accounts</p>
          <h1 className="acct-h1">Opening soon</h1>
          <p className="acct-muted">Sign in with Google, create an agent with $NOMAD and let it run on its own. This page opens once the last pieces are switched on.</p>
          <Link href="/ai" className="btn" style={{ marginTop: 16 }}>
            See Nomad AI at work
          </Link>
        </div>
      </main>
    );
  }
  return (
    <PrivyProvider
      appId={PRIVY_APP_ID}
      config={{
        loginMethods: ["google"],
        appearance: { theme: "light", accentColor: "#1d5cff", landingHeader: "Sign in to Nomad", showWalletLoginFirst: false },
        embeddedWallets: { ethereum: { createOnLogin: "users-without-wallets" }, showWalletUIs: false },
        defaultChain: robinhood,
        supportedChains: [robinhood]
      }}
    >
      <Account placeholder={placeholder} autoLogin={autoLogin} />
    </PrivyProvider>
  );
}

function Account({ placeholder, autoLogin }: { placeholder?: React.ReactNode; autoLogin: boolean }) {
  const { ready, authenticated, login, logout, getAccessToken } = usePrivy();
  const [asked, setAsked] = useState(false);
  useEffect(() => {
    // A tap on "Continue with Google" made before sign-in was ready opens it now.
    if (ready && !authenticated && autoLogin && !asked) {
      setAsked(true);
      login();
    }
  }, [ready, authenticated, autoLogin, asked, login]);
  const { wallets } = useWallets();
  const [client, setClient] = useState<Client | null>(null);
  const [error, setError] = useState<string | null>(null);
  const embedded = useMemo(() => wallets.find((w) => w.walletClientType === "privy"), [wallets]);

  useEffect(() => {
    let off = false;
    (async () => {
      if (!embedded) return;
      try {
        const provider = await embedded.getEthereumProvider();
        const owner = ownerFromProvider(embedded.address as Address, provider as never);
        const c = await accountClient(owner, 0n, getAccessToken);
        if (!off) setClient({ ...c, owner, signer: embedded.address as Address });
        // Counted once per visit as a signed-in person (see lib/server/stats.ts); never blocks the page.
        getAccessToken()
          .then((t) => (t ? fetch("/api/account/hello", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${t}` }, body: JSON.stringify({ account: c.account.address }) }) : null))
          .catch(() => undefined);
      } catch {
        if (!off) setError("Your account could not be opened. Reload the page to try again.");
      }
    })();
    return () => {
      off = true;
    };
  }, [embedded]);

  if (!ready) return placeholder ?? <Shell><p className="acct-muted">Loading</p></Shell>;
  if (!authenticated) {
    return (
      <Shell>
        <div className="acct-card">
          <h1 className="acct-h1">Create agents that run on their own.</h1>
          <p className="acct-muted">Sign in with Google. Your account on Robinhood Chain is made for you: no wallet app, no seed phrase, no ETH.</p>
          <button type="button" className="acct-primary" onClick={() => login()}>
            Continue with Google
          </button>
          <p className="acct-small">Agents on Nomad are created and paid for with $NOMAD.</p>
        </div>
      </Shell>
    );
  }
  if (error) return <Shell><p className="acct-error">{error}</p></Shell>;
  if (!client) return placeholder ?? <Shell><p className="acct-muted">Opening your account</p></Shell>;
  return (
    <Home
      client={client}
      onSignOut={() => {
        clearSnapshot();
        logout();
      }}
    />
  );
}

type AccountTab = "agents" | "connections" | "wallet" | "settings";
const TABS: { id: AccountTab; label: string }[] = [
  { id: "agents", label: "Agents" },
  { id: "connections", label: "Connections" },
  { id: "wallet", label: "Wallet" },
  { id: "settings", label: "Settings" }
];
/** Which part of the page holds a card, for links to it (#binance, #feedback). */
const TAB_OF_HASH: Record<string, AccountTab> = {
  "my-agents": "agents",
  robinhood: "connections",
  pons: "connections",
  liquid: "connections",
  coinbase: "connections",
  binance: "connections",
  ibkr: "connections",
  public: "connections",
  hyperliquid: "connections",
  polymarket: "connections",
  raeto: "connections",
  credits: "wallet",
  telegram: "settings",
  feedback: "settings"
};

function Shell({ children, right }: { children: React.ReactNode; right?: React.ReactNode }) {
  return (
    <main id="main" className="acct-wrap">
      <Toast />
      <div className="acct-top">
        {right}
      </div>
      {children}
    </main>
  );
}

function Home({ client, onSignOut }: { client: Client; onSignOut: () => void }) {
  const address = client.account.address as Address;
  const [bal, setBal] = useState<{ nomad: bigint; usdg: bigint } | null>(null);
  // True while the last balance read failed: the page says so instead of showing a stale or zero balance.
  const [balFailed, setBalFailed] = useState(false);
  const [credits, setCredits] = useState<string | null>(null);
  const [price, setPrice] = useState<number | null>(null); // dollars per 1 $NOMAD
  const [view, setView] = useState<"home" | "create">("home");
  // A draft from `nomad deploy` (an agent from another app) opens Create agent filled in.
  const [draft, setDraft] = useState<DeployDraft | null>(null);
  const [draftId, setDraftId] = useState<string | null>(null);
  useEffect(() => {
    // "Deploy an Agent" anywhere on the site opens Create agent straight away.
    if (new URLSearchParams(window.location.search).get("create") === "1") {
      setView("create");
      window.history.replaceState(null, "", window.location.pathname);
    }
  }, []);
  useEffect(() => {
    const id = new URLSearchParams(window.location.search).get("deploy");
    if (!id || !/^[A-Za-z0-9_-]{16,64}$/.test(id)) return;
    fetch(`/api/agents/draft/${id}`, { cache: "no-store" })
      .then(async (r) => {
        const j = await r.json();
        if (!r.ok) throw new Error(j.error ?? "This draft has expired. Run nomad deploy again.");
        setDraft(j.draft as DeployDraft);
        setDraftId(id);
        setView("create");
      })
      .catch((e) => window.dispatchEvent(new CustomEvent("nomad-account-error", { detail: (e as Error).message })))
      .finally(() => window.history.replaceState(null, "", window.location.pathname));
  }, []);
  const [sheet, setSheet] = useState<"funds" | "credits" | "buy" | "send" | "key" | null>(null);
  const [others, setOthers] = useState<Holding[]>([]);
  const [sendStart, setSendStart] = useState<Holding["token"] | undefined>(undefined);
  const [agentWallets, setAgentWallets] = useState<Address[]>([]);
  // The page in four parts. A link to a card (a sign-in coming back, #feedback) opens the part that holds it.
  const [tab, setTab] = useState<AccountTab>(() => TAB_OF_HASH[window.location.hash.slice(1)] ?? "agents");
  const pickTab = (t: AccountTab) => {
    setTab(t);
    if (window.location.hash) window.history.replaceState(null, "", window.location.pathname + window.location.search);
  };
  useEffect(() => {
    const id = window.location.hash.slice(1);
    if (!id || !TAB_OF_HASH[id]) return;
    const t = setTimeout(() => document.getElementById(id)?.scrollIntoView({ block: "start" }), 400);
    return () => clearTimeout(t);
  }, []);
  const { exportWallet } = usePrivy();
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [mintingOpen, setMintingOpen] = useState(false);
  const [version, setVersion] = useState(0);
  useEffect(() => {
    if (!AGENTS_CONTRACT) return;
    publicClient
      .readContract({ address: AGENTS_CONTRACT as Address, abi: parseAbi(["function mintingOpen() view returns (bool)"]), functionName: "mintingOpen" })
      .then(setMintingOpen)
      .catch(() => setMintingOpen(false));
  }, []);
  // In the closed beta, only beta testers can create agents while minting is open (lib/agents/beta.ts).
  const [beta, setBeta] = useState(false);
  useEffect(() => {
    if (!CREATE_BETA_ONLY) return;
    (async () => {
      const at = Date.now();
      const signature = await client.owner.signMessage({ message: betaMessage(at) });
      const r = await fetch("/api/agents/beta", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ signer: client.signer, at, signature }) });
      if (r.ok) setBeta(!!(await r.json()).beta);
    })().catch(() => undefined);
  }, [client]);
  const canCreate = mintingOpen && (!CREATE_BETA_ONLY || beta);

  useEffect(() => {
    retryPendingRegistrations().then((n) => n && setVersion((v) => v + 1));
  }, []);

  const refresh = useCallback(async () => {
    // Balances and credits load side by side; each shows as soon as it arrives.
    await Promise.all([
      balances(address)
        .then((b) => {
          setBal(b);
          setBalFailed(false);
          writeSnapshot({ address, nomad: fmtNomad(b.nomad), usdg: fmtUsdg(b.usdg) });
        })
        .catch(() => setBalFailed(true)),
      fetch(`/api/account/credits?account=${address}`, { cache: "no-store" })
        .then(async (r) => {
          const j = await r.json();
          setCredits(r.ok ? j.availableUsd : null);
          if (r.ok) writeSnapshot({ credits: j.availableUsd });
        })
        .catch(() => setCredits(null)),
      otherHoldings(address)
        .then(setOthers)
        .catch(() => undefined)
    ]);
  }, [address]);

  // The $NOMAD price and balances refresh every 30 seconds while the page is on screen, and at once when it comes
  // back into view, so dollar values move with the price. A failed price check keeps the last price.
  useEffect(() => {
    const loadPrice = () =>
      nomadForUsd(1)
        .then((n) => n > 0n && setPrice(1 / Number(formatUnits(n, 18))))
        .catch(() => undefined);
    const tick = () => {
      if (document.visibilityState !== "visible") return;
      refresh();
      loadPrice();
    };
    refresh();
    loadPrice();
    const timer = setInterval(tick, 30_000);
    document.addEventListener("visibilitychange", tick);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [refresh]);

  const usdOf = (n: bigint) => (price ? `$${(Number(formatUnits(n, 18)) * price).toFixed(2)}` : "");
  // Last visit's numbers, shown until fresh ones arrive.
  const [snap] = useState(() => {
    const s = readSnapshot();
    return s && s.address.toLowerCase() === address.toLowerCase() ? s : null;
  });
  useEffect(() => {
    if (bal && price) writeSnapshot({ usd: usdOf(bal.nomad) });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bal, price]);

  return (
    <Shell right={<button type="button" className="acct-quiet" onClick={onSignOut}>Sign out</button>}>
      {view === "create" ? (
        <Create client={client} bal={bal} usdOf={usdOf} draft={draft} draftId={draftId} mintingOpen={canCreate} onBack={() => (setView("home"), setDraft(null))} onConfirm={setConfirm} />
      ) : (
        <div className="acct-stack">
          <section className="acct-balance" aria-label="Balance">
            <div className="acct-label-dark">Your balance</div>
            <div className="acct-big">
              <span>{bal ? fmtNomad(bal.nomad) : (snap?.nomad ?? "...")}</span>
              <span className="acct-ticker">$NOMAD</span>
            </div>
            <div className="acct-sub-dark">
              {bal ? `${usdOf(bal.nomad)}${usdOf(bal.nomad) ? " · " : ""}USDG ${fmtUsdg(bal.usdg)}` : snap ? `${snap.usd}${snap.usd ? " · " : ""}USDG ${snap.usdg}` : ""}
            </div>
            {balFailed && <div className="acct-sub-dark">{bal ? "Couldn't refresh your balance. Retrying." : "Couldn't read your balance yet. Retrying."}</div>}
            <div className="acct-row">
              <button type="button" className="acct-lime" onClick={() => setSheet("buy")}>Get $NOMAD</button>
              <button type="button" className="acct-outline-dark" onClick={() => setSheet("funds")}>Add funds</button>
            </div>
            <div className="acct-row">
              <button
                type="button"
                className="acct-outline-dark"
                onClick={() => {
                  setSendStart(undefined);
                  setSheet("send");
                }}
              >
                Send
              </button>
            </div>
          </section>
          <p className="acct-small" style={{ textAlign: "center" }}>Agents on Nomad are created and paid for with $NOMAD.</p>

          <div className="acct-tabs" role="tablist" aria-label="Account sections">
            {TABS.map((t) => (
              <button key={t.id} type="button" role="tab" id={`tab-${t.id}`} aria-selected={tab === t.id} aria-controls={`panel-${t.id}`} className="acct-tab" onClick={() => pickTab(t.id)}>
                {t.label}
              </button>
            ))}
          </div>

          {tab === "agents" && (
            <div className="acct-stack" role="tabpanel" id="panel-agents" aria-labelledby="tab-agents">
              <section className="acct-card">
                {agentWallets.length === 0 && <span className="acct-chip">Next step</span>}
                <h2 className="acct-h2">{agentWallets.length ? "Deploy another agent" : "Deploy your first agent"}</h2>
                <p className="acct-body">Name it, pick what it does and set its limits. It runs by itself in Nomad&apos;s cloud.</p>
                <button type="button" className="acct-primary" onClick={() => setView("create")} disabled={!canCreate}>
                  {canCreate ? "Deploy an Agent" : "Deploying agents opens soon"}
                </button>
              </section>

              <MyAgents client={client} onConfirm={setConfirm} version={version} onAgents={setAgentWallets} />

              <BountyEntries client={client} />
              <BountySponsor client={client} onConfirm={setConfirm} />
              <BountyReview client={client} />
            </div>
          )}

          {tab === "connections" && (
            <div className="acct-stack" role="tabpanel" id="panel-connections" aria-labelledby="tab-connections">
              <p className="acct-small">Connect a place for one of your agents to work. Each has limits of its own, and you can disconnect at any time.</p>
              <h2 className="acct-group">Brokers and exchanges</h2>
              <RobinhoodCard client={client} account={address} />
              <CoinbaseCard client={client} account={address} />
              <BinanceCard client={client} account={address} />
              <IbkrCard client={client} account={address} />
              <PublicCard client={client} account={address} />
              <LiquidCard client={client} account={address} />
              <h2 className="acct-group">On-chain markets</h2>
              <HyperliquidCard client={client} account={address} />
              <PolymarketCard client={client} account={address} />
              <h2 className="acct-group">Launches</h2>
              <PonsCard client={client} account={address} />
              <h2 className="acct-group">AI</h2>
              <RaetoCard client={client} account={address} />
            </div>
          )}

          {tab === "wallet" && (
            <div className="acct-stack" role="tabpanel" id="panel-wallet" aria-labelledby="tab-wallet">
              <section className="acct-card" id="credits">
                <div className="acct-between">
                  <h2 className="acct-h3">Credits</h2>
                  <strong>{credits === null ? (snap?.credits ? `$${snap.credits}` : "...") : `$${credits}`}</strong>
                </div>
                <p className="acct-body">Credits pay for your agents&apos; thinking and their network fees.</p>
                <button type="button" className="acct-secondary" onClick={() => setSheet("credits")}>Add credits</button>
              </section>

              <OtherTokens
                holdings={others}
                account={address}
                onConfirm={setConfirm}
                onSend={(h) => {
                  setSendStart(h.token);
                  setSheet("send");
                }}
              />

              <section className="acct-card">
                <h2 className="acct-h3">Your account</h2>
                <p className="acct-body">Only you control it, through the key Privy keeps for your Google sign-in. Nomad&apos;s runner has no key to it: its keys reach only your agents&apos; wallets, where it trades within your limits.</p>
                <button type="button" className="acct-secondary" onClick={() => setSheet("key")}>Back up your key</button>
              </section>
            </div>
          )}

          {tab === "settings" && (
            <div className="acct-stack" role="tabpanel" id="panel-settings" aria-labelledby="tab-settings">
              <TelegramCard client={client} account={address} />
              <FeedbackCard client={client} />
              <StatsCard client={client} />
            </div>
          )}
        </div>
      )}

      {sheet === "funds" && (
        <Sheet title="Add funds" onClose={() => setSheet(null)}>
          <p className="acct-body">Send $NOMAD or USDG on Robinhood Chain to your account:</p>
          <code className="acct-address">{address}</code>
          <CopyButton text={address} label="Copy address" className="acct-secondary" />
          <p className="acct-small">Send on Robinhood Chain only. Funds sent from another network may be lost.</p>
        </Sheet>
      )}

      {sheet === "send" && (
        <SendSheet
          account={address}
          holdings={[
            { token: USDG, symbol: "USDG", decimals: 6, amount: bal?.usdg ?? 0n },
            { token: NOMAD, symbol: "$NOMAD", decimals: 18, amount: bal?.nomad ?? 0n },
            ...others
          ]}
          loading={!bal}
          onRetry={refresh}
          start={sendStart}
          agentWallets={agentWallets}
          onClose={() => setSheet(null)}
          onConfirm={(c) => {
            setSheet(null);
            setConfirm(c);
          }}
        />
      )}

      {sheet === "key" && (
        <Sheet title="Back up your key" onClose={() => setSheet(null)}>
          <p className="acct-body">
            Your Nomad account ({address.slice(0, 6)}...{address.slice(-4)}) is a smart account on Robinhood Chain, owned by one key. Privy keeps that key for your Google sign-in, so you
            normally never need it.
          </p>
          <p className="acct-body">A copy lets you control the account without this site. Anyone who sees it can take everything in the account and its agents.</p>
          <p className="acct-warn">Never paste it into a website or send it to anyone. Nomad will never ask for it.</p>
          <button
            type="button"
            className="acct-primary"
            onClick={() => {
              setSheet(null);
              exportWallet({ address: client.signer }).catch((e: unknown) => alertSoft(e));
            }}
          >
            Show my key (in Privy)
          </button>
        </Sheet>
      )}

      {sheet === "buy" && (
        <BuyNomad
          usdg={bal?.usdg ?? 0n}
          onClose={() => setSheet(null)}
          onConfirm={(usdg, out) => {
            setSheet(null);
            setConfirm({
              title: "Get $NOMAD",
              amount: `+${fmtNomad(out)} $NOMAD`,
              amountNote: `for ${fmtUsdg(usdg)} USDG`,
              rows: [["Swap through", "Stoa"], ["Network fee", "Included"], ["To", "Your account"]],
              build: async () => (await buyNomadCalls(usdg, address)).calls,
              done: { title: "$NOMAD added", body: `${fmtNomad(out)} $NOMAD is in your account.` }
            });
          }}
        />
      )}

      {sheet === "credits" && (
        <AddCredits
          bal={bal}
          onClose={() => setSheet(null)}
          onConfirm={(c) => {
            setSheet(null);
            setConfirm(c);
          }}
          address={address}
        />
      )}

      {confirm && (
        <Approve
          client={client}
          confirm={confirm}
          onClose={() => {
            setConfirm(null);
            refresh();
            setVersion((v) => v + 1);
          }}
          onHome={() => {
            setConfirm(null);
            setView("home");
            refresh();
            setVersion((v) => v + 1);
          }}
        />
      )}
    </Shell>
  );
}

type DeployDraft = { name: string; template: Template; instructions: string; trimmed: boolean; from: string; cloud: string[]; local: string[]; limits?: { perTradeUsd: string; tradesPerDay: number; runEveryHours?: number }; stack?: string[]; suggest?: string[]; link?: string; device?: string };

function Create({ client, bal, usdOf, draft, draftId, mintingOpen, onBack, onConfirm }: { client: Client; bal: { nomad: bigint; usdg: bigint } | null; usdOf: (n: bigint) => string; draft: DeployDraft | null; draftId: string | null; mintingOpen: boolean; onBack: () => void; onConfirm: (c: Confirm) => void }) {
  const [name, setName] = useState(draft?.name ?? "");
  const [template, setTemplate] = useState<Template>(draft?.template ?? "trader");
  const researcher = template === "researcher";
  const stocks = template === "stocks";
  const [stocksOk, setStocksOk] = useState(false);
  const [instructions, setInstructions] = useState(draft?.instructions ?? "");
  // Linking the terminal that ran nomad deploy: on by default, since it is usually the creator's own computer.
  const [linkTerminal, setLinkTerminal] = useState(!!draft?.link);
  const [perTrade, setPerTrade] = useState(draft?.limits?.perTradeUsd ?? "0.30");
  const [perDay, setPerDay] = useState(draft?.limits?.tradesPerDay ?? 3);
  const [every, setEvery] = useState<number>(draft?.limits?.runEveryHours ?? DEFAULT_RUN_EVERY_HOURS);
  const [burnBps, setBurnBps] = useState<bigint | null>(null);
  // 15 minutes is only for an agent with its own instructions: another kind falls back to the default.
  const schedule = runEveryOptions(template).includes(every) ? every : DEFAULT_RUN_EVERY_HOURS;
  const burnedOf = (f: bigint) => (f * (burnBps ?? 0n)) / 10_000n;
  // `fee` is what creating costs in $NOMAD: the contract's own fee while it has one, otherwise $5 at Stoa's price now.
  const [fee, setFee] = useState<bigint | null>(null);
  const [contractFee, setContractFee] = useState<bigint | null>(null);
  const dollarFee = contractFee === 0n;
  const agents = AGENTS_CONTRACT as Address;
  useEffect(() => {
    let off = false;
    const load = async () => {
      const f = await mintFee(agents);
      if (off) return;
      setContractFee(f);
      if (f > 0n) {
        setFee(f);
        setBurnBps(await mintBurnBps(agents));
      } else {
        setFee(await nomadForUsd(AGENT_FEE_USD));
        setBurnBps(AGENT_FEE_BURN_BPS);
      }
    };
    load().catch(() => setFee(null));
    const t = setInterval(() => load().catch(() => undefined), 30_000);
    return () => {
      off = true;
      clearInterval(t);
    };
  }, [agents]);
  const short = fee !== null && bal ? (bal.nomad >= fee ? 0n : fee - bal.nomad) : 0n;
  const ok = mintingOpen && name.trim().length > 0 && name.trim().length <= 64 && fee !== null && (template !== "blank" || instructions.trim().length > 0) && (!stocks || stocksOk);

  const go = async () => {
    if (!fee || !bal || contractFee === null) return;
    // $5 at Stoa's price right now, so the approval shows exactly what is paid.
    const cost = dollarFee ? await nomadForUsd(AGENT_FEE_USD) : fee;
    const short = bal.nomad >= cost ? 0n : cost - bal.nomad;

    let topUp: { usdg: bigint; calls: Call[] } | null = null;
    if (short > 0n) {
      // Buy what is missing with USDG, with a 3% cushion for the price moving.
      const perUsdg = await nomadForUsd(1);
      const usdg = (short * 10n ** 6n * 103n) / (perUsdg * 100n) + 1n;
      if (usdg > bal.usdg) throw new Error("Not enough $NOMAD or USDG to create the agent.");
      topUp = { usdg, calls: (await stoaQuote(USDG, NOMAD, usdg, client.account.address as Address)).calls };
    }
    // Venin checks written instructions before anything is paid: pasted text can carry planted orders.
    const own = template === "trader" ? "" : instructions.trim();
    if (own) {
      const vr = await fetch("/api/agents/check", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ instructions: own }) }).catch(() => null);
      const vj = vr && vr.ok ? ((await vr.json()) as { ok?: boolean; says?: string[] }) : null;
      if (vj && vj.ok === false) throw new Error(`Venin found what look like planted orders in these instructions${vj.says?.[0] ? ` (${vj.says[0]})` : ""}. Remove them and try again. Nothing was paid.`);
    }
    const salt = newSalt();
    const sr = await fetch(`/api/agents/session?signer=${client.signer}&salt=${salt}`, { cache: "no-store" });
    const sj = (await sr.json()) as { account?: Address; sessionAddress?: Address; error?: string };
    if (!sr.ok || !sj.account || !sj.sessionAddress) throw new Error(sj.error ?? "Agents are not switched on yet.");
    const pkg = agentPackage({ name: name.trim(), template, perTradeUsd: perTrade, tradesPerDay: perDay, ...(own ? { instructions: own } : {}), wallet: sj.account });
    let grant: Awaited<ReturnType<typeof grantSession>> | null = null;
    const nm = name.trim();
    onConfirm({
      title: `Approve: create agent "${nm}"`,
      amount: `-${fmtNomad(cost)} $NOMAD`,
      amountNote: usdOf(cost),
      rows: [
        ...(topUp ? ([["First, swap", `${fmtUsdg(topUp.usdg)} USDG for the missing $NOMAD`]] as [string, string][]) : []),
        ["Burned", `${fmtNomad(burnedOf(cost))} $NOMAD`],
        ["To Nomad's treasury", `${fmtNomad(cost - burnedOf(cost))} $NOMAD`],
        ["Its wallet", `${sj.account.slice(0, 6)}...${sj.account.slice(-4)}, yours`],
        ["Network fee", "Included"]
      ],
      note: researcher
        ? "It never trades: each run it researches and writes you a report. Like every agent it has its own wallet with Nomad's runner key (token approvals, Stoa swaps, and signing Stoa service payments within the Paid help limits you set). Pause it any time."
        : "Nomad's runner gets a key for this agent's wallet that can only approve tokens, call Stoa's swap and sign Stoa service payments, and its code keeps every trade and payment within your limits. Keep in it only what it should use. You stay its owner: withdraw or pause any time.",
      build: async () => {
        const agentClient = await accountClient(client.owner, salt, client.getToken);
        if (agentClient.account.address.toLowerCase() !== sj.account!.toLowerCase()) throw new Error("The agent's wallet did not match. Nothing was sent.");
        grant = await grantSession(agentClient.account, sj.sessionAddress!);
        return [...(topUp?.calls ?? []), ...mintCalls(agents, contractFee, nm, pkg.hash), ...(dollarFee ? feeCalls(cost, AGENT_FEE_BURN_BPS) : [])];
      },
      after: async (txHash) => {
        if (!grant) throw new Error("The agent was minted, but its set-up was not finished.");
        const signature = await client.owner.signMessage({ message: registerMessage(txHash, salt.toString()) });
        const payload = JSON.stringify({
            signer: client.signer,
            salt: salt.toString(),
            name: nm,
            template,
            perTradeUsd: perTrade,
            tradesPerDay: perDay,
            ...(own ? { instructions: own } : {}),
            ...(stocks ? { stocksConfirmed: true } : {}),
            ...(linkTerminal && draft?.link && draftId ? { terminalDraft: draftId } : {}),
            runEveryHours: schedule,
            sessionEntityId: grant.entityId,
            sessionDeadline: grant.deadline,
            deferredAction: grant.deferredAction,
            mintTx: txHash,
            signature
          });
        // Kept until the registration goes through, so a dropped connection is retried on the next visit.
        storeSet(`${PENDING_PREFIX}${txHash}`, payload);
        const r = await fetch("/api/agents/register", { method: "POST", headers: { "content-type": "application/json" }, body: payload });
        const j = await r.json();
        if (r.ok || r.status === 409) storeDel(`${PENDING_PREFIX}${txHash}`);
        if (!r.ok) throw new Error(j.error ?? "The agent was minted but could not be set up yet.");
        return researcher
          ? `${fmtNomad(cost)} $NOMAD paid, ${fmtNomad(burnedOf(cost))} burned. Keep some credits, and its first report comes within 15 minutes, under Your agents.`
          : `${fmtNomad(cost)} $NOMAD paid, ${fmtNomad(burnedOf(cost))} burned. Fund its wallet with USDG and keep some credits, and it starts within 15 minutes.`;
      },
      done: { title: `${nm} is created`, body: "" }
    });
  };

  return (
    <div className="acct-stack">
      <div className="acct-row" style={{ alignItems: "center" }}>
        <button type="button" className="acct-back" aria-label="Back to home" onClick={onBack}>
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M15 18l-6-6 6-6" /></svg>
        </button>
        <h1 className="acct-h1" style={{ margin: 0 }}>Deploy an agent</h1>
      </div>
      {draft && (
        <section className="acct-card">
          {draft.from.startsWith("Nomad Live: ") ? (
            <p className="acct-body">A clone of {draft.from.slice(12)} from Nomad Live, with its type, instructions and limits filled in. Check them, then create it.</p>
          ) : (
            <p className="acct-body">From your {draft.from} agent. Check its type and instructions, then set its limits.</p>
          )}
          {draft.stack && draft.stack.length > 0 && <p className="acct-small">It runs with {draft.stack.join(", ")}.</p>}
          {draft.cloud.length > 0 && <p className="acct-small">It can still use {draft.cloud.join(", ")} here.</p>}
          {draft.local.length > 0 && <p className="acct-small">Not in the cloud: {draft.local.join(", ")}. Those stay on your computer.</p>}
          {draft.suggest && draft.suggest.length > 0 && <p className="acct-small">Here instead: connect {draft.suggest.join(", ")} on this page once it is created.</p>}
          {draft.trimmed && <p className="acct-warn">Its instructions were shortened to fit 4,000 characters.</p>}
          {draft.link && (
            <label className="acct-confirm">
              <input type="checkbox" checked={linkTerminal} onChange={(e) => setLinkTerminal(e.target.checked)} />
              <span>
                Link the terminal on {draft.device ?? "your computer"} that ran nomad deploy. It can see this agent&apos;s runs and send it new instructions and tasks, but never change its limits or move money. Only link a terminal on your own computer. You can unlink it any time.
              </span>
            </label>
          )}
        </section>
      )}
      {!mintingOpen && <p className="acct-warn">Creating agents is paused right now. {draft ? "This draft is kept for 24 hours." : ""}</p>}
      <label className="acct-field">
        <span>Name</span>
        <input value={name} onChange={(e) => setName(e.target.value)} maxLength={64} placeholder="Scout" />
      </label>
      <fieldset className="acct-fieldset">
        <legend>What it does</legend>
        {(
          [
            ["trader", "Trader, like Nomad AI", "Researches tokens, checks them for safety, makes small trades."],
            ["stocks", "Stocks", "Trades Robinhood's stock tokens, like Nvidia or Tesla, around the clock, with its own checks."],
            ["researcher", "Researcher", "Looks into projects on Robinhood Chain and writes you a short report each run. Never trades."],
            ["blank", "Start from scratch", "Write its instructions yourself. It can research before it trades."]
          ] as const
        ).map(([id, title, body]) => (
          <button key={id} type="button" className="acct-option" aria-pressed={template === id} onClick={() => setTemplate(id)}>
            <span>
              <strong>{title}</strong>
              <span className="acct-small">{body}</span>
            </span>
            <span className="acct-dot" aria-hidden="true" />
          </button>
        ))}
      </fieldset>
      {template !== "trader" && (
        <label className="acct-field">
          <span>{researcher ? "What should it look into? (optional)" : stocks ? "How should it pick? (optional)" : "Instructions"}</span>
          <textarea value={instructions} onChange={(e) => setInstructions(e.target.value)} rows={4} maxLength={4000} placeholder={researcher ? DEFAULT_RESEARCH : stocks ? DEFAULT_STOCKS : undefined} />
        </label>
      )}
      {stocks && (
        <>
          <p className="acct-small">It buys a stock token only when Stoa can trade it, Robinhood has not halted it and its price is within {MAX_STOCK_GAP_PCT}% of Robinhood&apos;s own price, and sells at up {STOCK_TAKE_PROFIT_PCT}%, down {STOCK_STOP_LOSS_PCT}% or after 7 days. Fund its wallet with USDG.</p>
          <label className="acct-confirm">
            <input type="checkbox" checked={stocksOk} onChange={(e) => setStocksOk(e.target.checked)} />
            <span>{STOCKS_NOTICE}</span>
          </label>
        </>
      )}
      {!researcher && (
      <div className="acct-grid2">
        <label className="acct-field">
          <span>Per trade, at most (USDG)</span>
          <input value={perTrade} inputMode="decimal" onChange={(e) => setPerTrade(e.target.value.replace(/[^0-9.]/g, "").slice(0, 6))} />
        </label>
        <label className="acct-field">
          <span>Trades a day, at most</span>
          <input value={perDay} inputMode="numeric" onChange={(e) => setPerDay(Math.max(1, Math.min(10, Number(e.target.value.replace(/\D/g, "")) || 1)))} />
        </label>
      </div>
      )}
      <label className="acct-field">
        <span>How often it runs</span>
        <select value={schedule} onChange={(e) => setEvery(Number(e.target.value))}>
          {runEveryOptions(template).map((h) => (
            <option key={h} value={h}>
              {everyLabel(h)}
            </option>
          ))}
        </select>
      </label>
      <section className="acct-card">
        <div className="acct-between">
          <span>Creating an agent</span>
          <strong>{fee === null ? "..." : `${fmtNomad(fee)} $NOMAD`}</strong>
        </div>
        <p className="acct-small">{fee !== null && usdOf(fee) ? `${usdOf(fee)}, once. ` : ""}Network fee included. {fee !== null && burnBps !== null ? `${fmtNomad(burnedOf(fee))} $NOMAD is burned, the rest goes to Nomad's treasury.` : "Part is burned, the rest goes to Nomad's treasury."}</p>
        {fee !== null && bal && short > 0n && <p className="acct-warn">You have {fmtNomad(bal.nomad)} $NOMAD. The missing {fmtNomad(short)} will be bought with USDG in this step.</p>}
        {fee !== null && bal && short === 0n && <p className="acct-ok">You have {fmtNomad(bal.nomad)} $NOMAD. Enough to create it.</p>}
      </section>
      <button type="button" className="acct-primary" disabled={!ok} onClick={() => go().catch((e) => alertSoft(e))}>
        {fee === null ? "Deploy agent" : `Deploy agent · ${fmtNomad(fee)} $NOMAD`}
      </button>
      <p className="acct-small" style={{ textAlign: "center" }}>One approval. Nothing else to sign.</p>
    </div>
  );
}

function BuyNomad({ usdg, onClose, onConfirm }: { usdg: bigint; onClose: () => void; onConfirm: (usdg: bigint, out: bigint) => void }) {
  const [amount, setAmount] = useState("5");
  const [out, setOut] = useState<bigint | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const value = (() => {
    try {
      return parseUnits(amount || "0", 6);
    } catch {
      return 0n;
    }
  })();
  useEffect(() => {
    setOut(null);
    setErr(null);
    if (value <= 0n) return;
    const t = setTimeout(() => {
      stoaQuote(USDG, NOMAD, value)
        .then((q) => setOut(q.amountOut))
        .catch((e) => setErr(e.message));
    }, 400);
    return () => clearTimeout(t);
  }, [value]);
  return (
    <Sheet title="Get $NOMAD" onClose={onClose}>
      <label className="acct-field">
        <span>Pay with USDG (you have {fmtUsdg(usdg)})</span>
        <input value={amount} inputMode="decimal" onChange={(e) => setAmount(e.target.value.replace(/[^0-9.]/g, "").slice(0, 10))} />
      </label>
      <p className="acct-body">{err ?? (out !== null ? `You get about ${fmtNomad(out)} $NOMAD.` : value > 0n ? "Getting a price" : "")}</p>
      <button type="button" className="acct-primary" disabled={!out || value > usdg || value < MIN_TOPUP_USDG} onClick={() => out && onConfirm(value, out)}>
        {value > usdg ? "Not enough USDG" : value < MIN_TOPUP_USDG ? "At least 1 USDG" : "Continue"}
      </button>
      <p className="acct-small">Swapped through Stoa on Robinhood Chain. Prices move; the amount is checked again when you approve.</p>
    </Sheet>
  );
}

function AddCredits({ bal, address, onClose, onConfirm }: { bal: { nomad: bigint; usdg: bigint } | null; address: Address; onClose: () => void; onConfirm: (c: Confirm) => void }) {
  const [usd, setUsd] = useState("5");
  const [busy, setBusy] = useState(false);
  const claim = async (txHash: string) => {
    const r = await fetch("/api/account/credits", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ account: address, txHash }) });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error ?? "The top-up could not be counted yet.");
    return `$${j.addedUsd} added. Credits: $${j.availableUsd}.`;
  };
  const dollars = Math.max(1, Math.min(100, Number(usd) || 0));
  const payNomad = async () => {
    setBusy(true);
    try {
      const nomad = await nomadForUsd(dollars);
      if (!bal || bal.nomad < nomad) throw new Error(`That needs about ${fmtNomad(nomad)} $NOMAD; you have ${fmtNomad(bal?.nomad ?? 0n)}. Get $NOMAD first, or pay with USDG.`);
      onConfirm({
        title: "Add credits with $NOMAD",
        amount: `-${fmtNomad(nomad)} $NOMAD`,
        amountNote: `$${(dollars * 1.1).toFixed(2)} of credits (+10%)`,
        rows: [["Swapped to USDG for", "Nomad's treasury"], ["Network fee", "Included"], ["Credits", "Can't be withdrawn"]],
        build: () => topUpNomadCalls(nomad),
        after: claim,
        done: { title: "Credits added", body: "" }
      });
    } finally {
      setBusy(false);
    }
  };
  const payUsdg = () => {
    const amount = parseUnits(dollars.toFixed(2), 6);
    onConfirm({
      title: "Add credits with USDG",
      amount: `-${fmtUsdg(amount)} USDG`,
      amountNote: `$${dollars.toFixed(2)} of credits`,
      rows: [["To", "Nomad's treasury"], ["Network fee", "Included"], ["Credits", "Can't be withdrawn"]],
      build: async () => topUpUsdgCalls(amount),
      after: claim,
      done: { title: "Credits added", body: "" }
    });
  };
  return (
    <Sheet title="Add credits" onClose={onClose}>
      <label className="acct-field">
        <span>Amount, in dollars (1 to 100)</span>
        <input value={usd} inputMode="decimal" onChange={(e) => setUsd(e.target.value.replace(/[^0-9.]/g, "").slice(0, 6))} />
      </label>
      <button type="button" className="acct-primary" disabled={busy || !bal} onClick={() => payNomad().catch((e) => alertSoft(e))}>
        Pay with $NOMAD (+10% credits)
      </button>
      <button type="button" className="acct-secondary" disabled={!bal || (bal && bal.usdg < parseUnits(dollars.toFixed(2), 6))} onClick={payUsdg}>
        Pay with USDG
      </button>
      <p className="acct-small">Credits pay for your agents&apos; thinking and their network fees. They are prepaid and can&apos;t be withdrawn.</p>
    </Sheet>
  );
}

function Approve({ client, confirm, onClose, onHome }: { client: Client; confirm: Confirm; onClose: () => void; onHome: () => void }) {
  const [state, setState] = useState<"ask" | "sending" | "done" | "error">("ask");
  const [message, setMessage] = useState("");
  const [tx, setTx] = useState<string | null>(null);
  const approve = async () => {
    setState("sending");
    try {
      const calls = await confirm.build();
      const { txHash } = await send(confirm.via ?? client, calls);
      setTx(txHash);
      let extra = "";
      if (confirm.after) {
        for (let i = 0; i < 5; i++) {
          try {
            extra = (await confirm.after(txHash)) ?? "";
            break;
          } catch (e) {
            if (i === 4) extra = (e as Error).message;
            await new Promise((r) => setTimeout(r, 3000));
          }
        }
      }
      setMessage(extra || confirm.done.body);
      setState("done");
    } catch (e) {
      setMessage((e as Error).message?.slice(0, 200) || "It did not go through. Your funds did not move.");
      setState("error");
    }
  };
  const address = (confirm.via ?? client).account.address;
  return (
    <div className="acct-overlay" role="presentation">
      <section className="acct-sheet" role="dialog" aria-modal="true" aria-labelledby="approve-title">
        <div className="acct-handle" aria-hidden="true" />
        {state === "done" ? (
          <div className="acct-done">
            <div className="acct-check" aria-hidden="true">
              <svg width="30" height="30" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5" /></svg>
            </div>
            <h2 id="approve-title" className="acct-h2">{confirm.done.title}</h2>
            <p className="acct-body">{message}</p>
            {tx && (
              <a href={`https://robinhoodchain.blockscout.com/tx/${tx}`} target="_blank" rel="noopener noreferrer">
                View on the explorer
              </a>
            )}
            <button type="button" className="acct-primary" onClick={onHome}>Back to home</button>
          </div>
        ) : (
          <>
            <div className="acct-between">
              <div className="acct-row" style={{ alignItems: "center" }}>
                <span className="acct-app-icon"><Mark size={18} /></span>
                <span>
                  <strong style={{ display: "block", fontSize: 14 }}>Nomad</strong>
                  <span className="acct-mono">www.thenomad.website</span>
                </span>
              </div>
              <span className="acct-pill"><span className="acct-green-dot" aria-hidden="true" />Robinhood Chain</span>
            </div>
            <h2 id="approve-title" className="acct-label-light">{confirm.title}</h2>
            <div>
              <div className="acct-amount">{confirm.amount}</div>
              <div className="acct-muted">{confirm.amountNote}</div>
            </div>
            <dl className="acct-rows">
              {[...confirm.rows, ["From", `${confirm.via ? "Agent wallet" : "Your account"} ${address.slice(0, 6)}...${address.slice(-4)}`] as [string, string]].map(([k, v]) => (
                <div key={k}>
                  <dt>{k}</dt>
                  <dd>{v}</dd>
                </div>
              ))}
            </dl>
            {confirm.note && <p className="acct-small">{confirm.note}</p>}
            {state === "error" && <p className="acct-error">{message}</p>}
            <div className="acct-grid2">
              <button type="button" className="acct-secondary" onClick={onClose} disabled={state === "sending"}>Cancel</button>
              <button type="button" className="acct-primary" onClick={approve} disabled={state === "sending"}>
                {state === "sending" ? "Approving" : state === "error" ? "Try again" : "Approve"}
              </button>
            </div>
            <p className="acct-small" style={{ textAlign: "center" }}>Signed in with Google · Privy keeps your key, Nomad never sees it</p>
          </>
        )}
      </section>
    </div>
  );
}

const PENDING_PREFIX = "nomad:pending-agent:";
const storeSet = (k: string, v: string) => {
  try {
    localStorage.setItem(k, v);
  } catch {
    /* storage unavailable: the page's own retries still run */
  }
};
const storeDel = (k: string) => {
  try {
    localStorage.removeItem(k);
  } catch {
    /* nothing to do */
  }
};

/** Finishes setting up agents whose mint went through but whose registration did not. Returns how many it finished. */
async function retryPendingRegistrations(): Promise<number> {
  let keys: string[] = [];
  try {
    keys = Object.keys(localStorage).filter((k) => k.startsWith(PENDING_PREFIX));
  } catch {
    return 0;
  }
  let done = 0;
  for (const k of keys) {
    const body = localStorage.getItem(k);
    if (!body) continue;
    try {
      const r = await fetch("/api/agents/register", { method: "POST", headers: { "content-type": "application/json" }, body });
      if (r.ok || r.status === 409 || r.status === 400 || r.status === 403) storeDel(k);
      if (r.ok) done++;
    } catch {
      /* try again next visit */
    }
  }
  return done;
}

/** Shows a short error at the top of the page for a few seconds (no browser dialogs). */
export function alertSoft(e: unknown) {
  window.dispatchEvent(new CustomEvent("nomad-account-error", { detail: (e as Error)?.message ?? "Something went wrong. Nothing was sent." }));
}

function Toast() {
  const [msg, setMsg] = useState<string | null>(null);
  useEffect(() => {
    let t: ReturnType<typeof setTimeout>;
    const on = (e: Event) => {
      setMsg(String((e as CustomEvent).detail).slice(0, 200));
      clearTimeout(t);
      t = setTimeout(() => setMsg(null), 6000);
    };
    window.addEventListener("nomad-account-error", on);
    return () => window.removeEventListener("nomad-account-error", on);
  }, []);
  return msg ? (
    <p className="acct-toast" role="alert">
      {msg}
    </p>
  ) : null;
}
