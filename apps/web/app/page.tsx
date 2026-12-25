import Link from "next/link";
import { LatestRun } from "@/components/LiveArena";
import { ProofTotals } from "@/components/ProofTotals";
import { SiteFooter } from "@/components/SiteFooter";
import { StackGrid } from "@/components/StackGrid";

const LOOP = [
  { t: "Research", d: "It reads the market and the services it is allowed to use, then picks at most one idea." },
  { t: "Check", d: "Stoa, Rushr and OddsEngine check the token before anything is signed. A warning rules it out." },
  { t: "Act inside limits", d: "Nomad's runner refuses any trade, payment or order past the limits you set, and logs that it did." },
  { t: "Record", d: "Every step is logged with the service that did it and its transaction, on your account and on Live." }
];

const DEPLOY = [
  { t: "Sign in", d: "Sign in with Google. Privy makes the key that owns your account and keeps it for your sign-in; Nomad never holds it, and you can export it. No wallet app, no ETH." },
  { t: "Deploy", d: "A Trader, a Stocks agent, a Researcher, or your own instructions. A one-time fee of $5 in $NOMAD: $1 is burned, the rest goes to Nomad's treasury." },
  { t: "Set limits", d: "The most one trade may use and how many a day. Connect a broker or exchange if you like, each with limits of its own." },
  { t: "Watch", d: "Every move it makes is listed with its transaction. Show it on Live if you want others to see it and clone it." }
];

export default function Home() {
  return (
    <>
      <main id="main" className="home-main">
        <section className="hero">
          <div className="hero-panel on-blue">
            <div className="wrap home-hero">
              <div>
                <h1>Autonomous Agents with Guardrails</h1>
                <p className="lede">Deploy AI agents that trade, research, pay, and earn across 35+ apps and markets, inside hard spending limits you control.</p>
                <div className="hero-actions">
                  <Link href="/account?create=1" className="btn btn-lime">
                    Deploy an Agent
                  </Link>
                  <Link href="/live" className="btn btn-ghost">
                    Watch Live Agents
                  </Link>
                </div>
                <p className="home-fee">$5 in $NOMAD to deploy, $1 of it burned.</p>
              </div>
              <LatestRun />
            </div>
          </div>
        </section>

        <section className="section home-proof" aria-label="Live totals">
          <div className="wrap">
            <ProofTotals />
          </div>
        </section>

        <section className="section" id="how">
          <div className="wrap">
            <div className="section-head">
              <div>
                <p className="label">Every agent loop</p>
                <h2 style={{ marginTop: 12 }}>Research, check, act, record. Every run.</h2>
              </div>
              <p>
                Agents run in Nomad&apos;s cloud with the integrated stack below. They trade real money and can lose it; the limits are enforced by Nomad&apos;s runner, not left to the AI. <Link href="/docs/agents">How agents work</Link>.
              </p>
            </div>
            <ol className="steps steps-grid">
              {LOOP.map((s, i) => (
                <li key={s.t}>
                  <span className="num">{String(i + 1).padStart(2, "0")}</span>
                  <h3>{s.t}</h3>
                  <p>{s.d}</p>
                </li>
              ))}
            </ol>
          </div>
        </section>

        <section className="section" id="stack">
          <div className="wrap">
            <div className="section-head">
              <div>
                <p className="label">The integrated stack</p>
                <h2 style={{ marginTop: 12 }}>What powers every agent.</h2>
              </div>
              <p>
                Grouped by what each part does inside a Nomad agent. Each step on <Link href="/live">Live</Link> is credited to the service that did it.
              </p>
            </div>
            <StackGrid compact groups={["safety", "rails", "venues"]} />
          </div>
        </section>

        <section className="section" id="deploy">
          <div className="wrap split">
            <div>
              <p className="label">Deploy</p>
              <h2 style={{ marginTop: 12 }}>An agent of your own in a few minutes.</h2>
              <p className="lede" style={{ marginTop: 18 }}>
                No server, no wallet app, no setup on your computer. Take everything back at any time.
              </p>
              <div className="row" style={{ display: "flex", flexWrap: "wrap", gap: 12, marginTop: 24 }}>
                <Link href="/account?create=1" className="btn">
                  Deploy an Agent
                </Link>
                <Link href="/live" className="btn btn-quiet">
                  Watch Live Agents
                </Link>
              </div>
              <p className="muted" style={{ marginTop: 16, fontSize: "0.92rem" }}>
                Agents trade real money and can lose it. Nothing here is financial advice.
              </p>
            </div>
            <dl style={{ margin: 0 }}>
              {DEPLOY.map((c) => (
                <div key={c.t} style={{ display: "grid", gridTemplateColumns: "110px 1fr", gap: 16, padding: "16px 0", borderBottom: "1px solid var(--line)" }}>
                  <dt style={{ fontWeight: 600 }}>{c.t}</dt>
                  <dd style={{ margin: 0, color: "var(--ink-2)" }}>{c.d}</dd>
                </div>
              ))}
            </dl>
          </div>
        </section>

        <section style={{ padding: "64px 0" }}>
          <div className="wrap">
            <div className="cta-band">
              <h2>Watch the proof, then deploy your own.</h2>
              <div className="row">
                <Link href="/account?create=1" className="btn btn-lime">
                  Deploy an Agent
                </Link>
                <Link href="/live" className="btn btn-ghost">
                  Watch Live Agents
                </Link>
              </div>
            </div>
            <p className="home-import">
              Already built an agent in Claude Code, Cursor, OpenClaw, Codex, Windsurf or Cline? <Link href="/import">Import it into Nomad</Link> to give it live rails and hard spend limits.
            </p>
          </div>
        </section>
      </main>
      <SiteFooter />
    </>
  );
}
