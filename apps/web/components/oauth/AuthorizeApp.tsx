"use client";
/**
 * The Allow page for apps connecting to Nomad (ChatGPT, Claude): sign in with Google as on the account page, see
 * what the app may do, and Allow (a signature from the sign-in wallet) or Cancel. Either way the app gets its answer
 * at the address it registered.
 */
import { useEffect, useMemo, useState } from "react";
import { PrivyProvider, usePrivy, useWallets } from "@privy-io/react-auth";
import type { Address } from "viem";
import { ownerFromProvider, robinhood } from "@/lib/accounts/client";
import { PRIVY_APP_ID } from "@/lib/accounts/chain";

type Req = { clientId: string; redirectUri: string; challenge: string; method: string; state: string; responseType: string };

const allowMessage = (clientId: string, clientName: string, signer: string, at: number) =>
  `Nomad: allow ${clientName} (${clientId}) to see and manage my agents for ${signer.toLowerCase()} at ${at}. It cannot move my money.`;

export function AuthorizeApp() {
  if (!PRIVY_APP_ID) return <Box><p className="acct-muted">Sign-in isn&apos;t set up on this site.</p></Box>;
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
      <Authorize />
    </PrivyProvider>
  );
}

function Box({ children }: { children: React.ReactNode }) {
  return (
    <main id="main" className="acct-wrap">
      <div className="acct-card">{children}</div>
    </main>
  );
}

function Authorize() {
  const { ready, authenticated, login } = usePrivy();
  const { wallets } = useWallets();
  const embedded = useMemo(() => wallets.find((w) => w.walletClientType === "privy"), [wallets]);
  const req = useMemo<Req | null>(() => {
    if (typeof window === "undefined") return null;
    const q = new URLSearchParams(window.location.search);
    return { clientId: q.get("client_id") ?? "", redirectUri: q.get("redirect_uri") ?? "", challenge: q.get("code_challenge") ?? "", method: q.get("code_challenge_method") ?? "", state: q.get("state") ?? "", responseType: q.get("response_type") ?? "" };
  }, []);
  const [app, setApp] = useState<{ name: string; redirectOk: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!req) return;
    if (req.responseType !== "code" || req.method !== "S256" || !req.challenge) {
      setError("This sign-in link is missing parts Nomad needs. Start again from the app.");
      return;
    }
    fetch(`/api/oauth/client?client_id=${encodeURIComponent(req.clientId)}&redirect_uri=${encodeURIComponent(req.redirectUri)}`, { cache: "no-store" })
      .then(async (r) => {
        const j = await r.json();
        if (!r.ok) throw new Error(j.error);
        if (!j.redirectOk) throw new Error("This app's return address doesn't match what it registered, so Nomad won't send you there.");
        setApp(j);
      })
      .catch((e: Error) => setError(e.message || "Nomad couldn't check this app."));
  }, [req]);

  const back = (params: Record<string, string>) => {
    const u = new URL(req!.redirectUri);
    for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
    if (req!.state) u.searchParams.set("state", req!.state);
    window.location.href = u.toString();
  };

  const allow = async () => {
    if (!req || !app || !embedded) return;
    setBusy(true);
    setError(null);
    try {
      const provider = await embedded.getEthereumProvider();
      const owner = ownerFromProvider(embedded.address as Address, provider as never);
      const at = Date.now();
      const signature = await owner.signMessage({ message: allowMessage(req.clientId, app.name, embedded.address, at) });
      const r = await fetch("/api/oauth/approve", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ client_id: req.clientId, redirect_uri: req.redirectUri, code_challenge: req.challenge, code_challenge_method: req.method, state: req.state, signer: embedded.address, at, signature })
      });
      const j = await r.json();
      if (!r.ok || !j.redirect) throw new Error(j.error ?? "That didn't go through.");
      window.location.href = j.redirect;
    } catch (e) {
      setError((e as Error).message || "That didn't go through.");
      setBusy(false);
    }
  };

  if (error) return <Box><h1 className="acct-h1">Can&apos;t connect</h1><p className="acct-muted">{error}</p></Box>;
  if (!ready || !app) return <Box><p className="acct-muted">Loading</p></Box>;
  if (!authenticated)
    return (
      <Box>
        <h1 className="acct-h1">Connect {app.name} to Nomad</h1>
        <p className="acct-muted">Sign in with the Google account you use on Nomad.</p>
        <button type="button" className="acct-primary" onClick={() => login()}>
          Continue with Google
        </button>
      </Box>
    );
  if (!embedded) return <Box><p className="acct-muted">Opening your account</p></Box>;
  return (
    <Box>
      <h1 className="acct-h1">Allow {app.name}?</h1>
      <p className="acct-muted">{app.name} will be able to:</p>
      <ul className="acct-body" style={{ margin: "4px 0 12px", paddingLeft: 20, display: "grid", gap: 6 }}>
        <li>See your agents, what they hold and are worth, and their moves</li>
        <li>Pause, resume or run them, and change their trading limits</li>
      </ul>
      <p className="acct-small">It can&apos;t move your money: funding, withdrawing and paid help stay on your account page. Disconnect it any time from {app.name}&apos;s settings.</p>
      <button type="button" className="acct-primary" onClick={allow} disabled={busy}>
        {busy ? "Allowing..." : "Allow"}
      </button>
      <button type="button" className="acct-quiet" onClick={() => back({ error: "access_denied" })} disabled={busy}>
        Cancel
      </button>
    </Box>
  );
}
