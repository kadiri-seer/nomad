import { ScoreView } from "@/components/ScoreView";
import { SiteFooter } from "@/components/SiteFooter";

export const metadata = { title: "Nomad Score", description: "An agent's Nomad Score: the credit score for AI agents, with the record behind it." };

export default async function ScorePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return (
    <>
      <main id="main" className="wrap ai-page score-page">
        <ScoreView id={decodeURIComponent(id)} />
      </main>
      <SiteFooter />
    </>
  );
}
