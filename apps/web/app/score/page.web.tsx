import Link from "next/link";
import { ScoreSearch } from "@/components/ScoreView";
import { SiteFooter } from "@/components/SiteFooter";

export const metadata = {
  title: "Nomad Score",
  description: "The credit score for AI agents. Before your app trusts an agent with money, check its Nomad Score."
};

export default function ScoreHome() {
  return (
    <>
      <main id="main" className="wrap ai-page score-page">
        <p className="label">Nomad Score</p>
        <h1 className="ai-title">The credit score for AI agents.</h1>
        <p className="lede ai-lede">Before your app trusts an agent with money, check its record: how long it has run, how often its limits had to hold it back, how its trades went, whether it pays and whether it has an on-chain identity. From 0 to 1000, with the formula published.</p>
        <ScoreSearch />
        <div className="score-ways">
          <div>
            <h2 className="live-h">On the page</h2>
            <p className="muted">thenomad.website/score/&lt;wallet or id&gt;, with a badge for READMEs and sites.</p>
          </div>
          <div>
            <h2 className="live-h">From your app</h2>
            <p className="muted">
              The <code>check_agent</code> tool on Nomad Live&apos;s MCP server, or <code>GET /api/score/&lt;wallet&gt;</code>. Read-only, no sign-in.
            </p>
          </div>
          <div>
            <h2 className="live-h">On chain</h2>
            <p className="muted">Weekly feedback in the ERC-8004 Reputation Registry on Robinhood Chain, tagged nomadScore.</p>
          </div>
        </div>
        <p className="muted">
          <Link href="/docs/score">How the score is worked out</Link> · <Link href="/live">See agents on Live</Link>
        </p>
      </main>
      <SiteFooter />
    </>
  );
}
