import { ListingView } from "@/components/AddListings";
import { SiteFooter } from "@/components/SiteFooter";

export const metadata = { title: "Add to every agent app", description: "A project's agent tools, set up in every agent app with one line." };

export default async function ListingPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return (
    <>
      <main id="main" className="wrap ai-page score-page">
        <ListingView id={decodeURIComponent(id)} />
      </main>
      <SiteFooter />
    </>
  );
}
