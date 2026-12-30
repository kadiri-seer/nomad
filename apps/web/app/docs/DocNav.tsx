"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

const LINKS = [
  { href: "/docs", label: "Getting started" },
  { href: "/docs/your-nomad", label: "Your Nomad" },
  { href: "/docs/format", label: "Agent format" },
  { href: "/docs/adapters", label: "Platforms" },
  { href: "/docs/security", label: "Security" },
  { href: "/docs/agents", label: "Create an agent" },
  { href: "/docs/score", label: "Nomad Score" },
  { href: "/docs/add", label: "List your tools" },
  { href: "/docs/nomad-ai", label: "Nomad AI" },
  { href: "/docs/token", label: "Token and bounties" }
];

export function DocNav() {
  const p = usePathname();
  return (
    <nav className="doc-nav" aria-label="Documentation">
      {LINKS.map((l) => (
        <Link key={l.href} href={l.href} aria-current={p === l.href ? "page" : undefined}>
          {l.label}
        </Link>
      ))}
    </nav>
  );
}
