import Link from "next/link";
import { LiveArena } from "@/components/LiveArena";
import { SiteFooter } from "@/components/SiteFooter";
import { StackGrid } from "@/components/StackGrid";

export const metadata = {
  title: "Live Agents",
  description: "Nomad's house agents and opted-in agents, live: every check, memory, payment and trade, credited to the service that did it, with transaction links and one-click clone."
};

export default function LivePage() {
  return (
    <>
      <main id="main" className="wrap ai-page">
        <p className="label">Live Agents</p>
        <h1 className="ai-title">Watch agents work, inside their limits.</h1>
        <p className="lede ai-lede">
          Every run of Nomad&apos;s house agents, and of agents whose creators chose to show them: what each one checked, remembered, paid and traded, credited to the service that did it, and where a limit held it back. Clone any of them into your own agent.
        </p>
        <div className="hero-actions" style={{ marginBottom: 32 }}>
          <Link href="/account?create=1" className="btn btn-lime">
            Deploy an Agent
          </Link>
          <a href="#live-api" className="btn btn-quiet">
            Use the live API
          </a>
        </div>

        <LiveArena />

        <section className="live-section" aria-labelledby="stack-h">
          <h2 id="stack-h" className="live-h">The stack behind every run</h2>
          <StackGrid />
        </section>

        <section className="live-section" id="live-api" aria-labelledby="api-h">
          <h2 id="api-h" className="live-h">Live API and MCP</h2>
          <p className="ai-panel-intro">Read-only, no sign-in. Read the feed, or check an action against a spending policy with Nomad&apos;s guardrails before your agent acts. Nothing is signed or sent.</p>
          <dl className="kv">
            <dt>Feed</dt>
            <dd>
              <code>GET https://www.thenomad.website/api/live</code> (add <code>?part=agents</code>, <code>runs</code> or <code>totals</code>)
            </dd>
            <dt>Limit check</dt>
            <dd>
              <code>POST https://www.thenomad.website/api/live/check</code> with <code>{"{ policy, action }"}</code>
            </dd>
            <dt>MCP server</dt>
            <dd>
              <code>https://www.thenomad.website/api/live/mcp</code>: <code>live_feed</code>, <code>live_agents</code>, <code>live_totals</code>, <code>check_action</code>
            </dd>
          </dl>
          <p className="muted ai-note">
            Read the details in the <Link href="/docs/agents#live-api">agents docs</Link>. Agents trade real money and can lose it. Nothing here is financial advice, and past results say nothing about future ones.
          </p>
        </section>
      </main>
      <SiteFooter />
    </>
  );
}
