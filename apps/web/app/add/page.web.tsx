import { AddHome } from "@/components/AddListings";
import { SiteFooter } from "@/components/SiteFooter";

export const metadata = {
  title: "Add to every agent app",
  description: "One line adds a project's agent tools to Claude Code, Codex, Cursor, Gemini CLI, OpenClaw, Hermes and the Claude desktop app. Projects list themselves with one file."
};

export default function AddPage() {
  return (
    <>
      <main id="main" className="wrap ai-page score-page">
        <p className="label">Add to every agent app</p>
        <h1 className="ai-title">One file. Every agent app.</h1>
        <p className="lede ai-lede">
          A project describes its agent tools once, in a nomad.json on its own domain. Then one line sets them up in every agent app you use, with keys kept on your computer and money tools behind Nomad Guard.
        </p>
        <AddHome />
      </main>
      <SiteFooter />
    </>
  );
}
