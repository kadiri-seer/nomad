import type { Metadata, Viewport } from "next";
import "@fontsource-variable/schibsted-grotesk";
import "@fontsource/ibm-plex-mono/400.css";
import "@fontsource/ibm-plex-mono/500.css";
import "./globals.css";
import { SiteHeader } from "@/components/SiteHeader";
import { THEME_SCRIPT } from "@/lib/theme";

// Absolute URLs for link previews. Vercel provides the production host; NEXT_PUBLIC_SITE_URL overrides it (for a custom domain).
// Links in share cards (og:image) point at the real site in production, whichever address Vercel gives the project.
const site = process.env.NEXT_PUBLIC_SITE_URL ?? (process.env.VERCEL_ENV === "production" ? "https://www.thenomad.website" : process.env.VERCEL_PROJECT_PRODUCTION_URL ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}` : "http://127.0.0.1:4317");

export const metadata: Metadata = {
  metadataBase: new URL(site),
  title: { default: "Nomad — Autonomous Agents with Guardrails", template: "%s | Nomad" },
  description: "Deploy AI agents that trade, research, pay, and earn across 35+ apps and markets, inside hard spending limits you control.",
  applicationName: "Nomad",
  // The name under the icon when the site is saved to a phone's home screen. Not a full-screen app: sign-in and wallet
  // steps keep working as they do in the browser.
  appleWebApp: { title: "Nomad", capable: false },
  openGraph: {
    title: "Nomad — Autonomous Agents with Guardrails",
    description: "Deploy AI agents that trade, research, pay, and earn across 35+ apps and markets, inside hard spending limits you control.",
    type: "website",
    siteName: "Nomad",
    url: "/"
  },
  twitter: {
    card: "summary_large_image",
    title: "Nomad — Autonomous Agents with Guardrails",
    description: "Deploy AI agents that trade, research, pay, and earn across 35+ apps and markets, inside hard spending limits you control.",
    site: "@thenomadlabs",
    creator: "@thenomadlabs"
  }
};

export const viewport: Viewport = {
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#efede6" },
    { media: "(prefers-color-scheme: dark)", color: "#141412" }
  ],
  width: "device-width",
  initialScale: 1
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_SCRIPT }} />
      </head>
      <body>
        <a href="#main" className="skip-link">
          Skip to content
        </a>
        <SiteHeader />
        {children}
      </body>
    </html>
  );
}
