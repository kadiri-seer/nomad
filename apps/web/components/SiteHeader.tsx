"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { Logo } from "./Logo";
import { X_HANDLE, X_URL, XIcon } from "./Social";
import { ThemeToggle } from "./ThemeToggle";
import { webOnly } from "@/lib/site";

/** The few links people look for first. Everything else sits under More, so the bar stays calm. */
const LINKS = [
  { href: "/account?create=1", label: "Deploy" },
  { href: "/live", label: "Live Agents" },
  { href: "/economy", label: "Economy" },
  { href: webOnly("/bounties"), label: "Bounties" },
  { href: "/import", label: "Import" }
];
/** Under More, in two groups: reading about Nomad, and tools for moving agents. */
const MORE_GROUPS = [
  {
    title: "Learn",
    links: [
      { href: "/ai", label: "Nomad AI", note: "Our house agent, live" },
      { href: "/docs", label: "Docs", note: "How agents and imports work" },
      { href: "/docs/security", label: "Security", note: "Limits, keys and checks" }
    ]
  },
  {
    title: "Tools",
    links: [
      { href: "/docs/adapters", label: "Platforms", note: "Apps Nomad imports from" },
      { href: "/inspect", label: "Inspector", note: "Look inside a package" },
      { href: "/app", label: "Local app", note: "Move agents on your computer" }
    ]
  }
];
/** The mobile menu shows the main links without Deploy: its button sits at the top. */
const MOBILE_LINKS = LINKS.filter((l) => l.label !== "Deploy");

export function SiteHeader() {
  const [open, setOpen] = useState(false);
  const [more, setMore] = useState(false);
  const moreRef = useRef<HTMLDivElement>(null);
  const pathname = usePathname();
  // Whether this device is signed in to a Nomad account: the account page keeps a small summary here while it is.
  const [account, setAccount] = useState<string | null>(null);
  useEffect(() => {
    const read = () => {
      try {
        const s = JSON.parse(localStorage.getItem("nomad:account-snapshot") ?? "null") as { address?: string; nomad?: string } | null;
        setAccount(s?.address ? (s.nomad && s.nomad !== "..." ? `${s.nomad} $NOMAD` : `${s.address.slice(0, 6)}...${s.address.slice(-4)}`) : null);
      } catch {
        setAccount(null);
      }
    };
    read();
    window.addEventListener("storage", read);
    return () => window.removeEventListener("storage", read);
  }, [pathname]);
  useEffect(() => {
    setOpen(false);
    setMore(false);
  }, [pathname]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setOpen(false);
      setMore(false);
    };
    const onClick = (e: MouseEvent) => {
      if (moreRef.current && !moreRef.current.contains(e.target as Node)) setMore(false);
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("click", onClick);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("click", onClick);
    };
  }, []);
  return (
    <header className="site-header">
      <div className="wrap">
        <Link href="/" className="brand" aria-label="Nomad home">
          <Logo />
        </Link>
        <nav className="nav" aria-label="Main">
          {LINKS.map((l) => (
            <Link key={l.href} href={l.href} aria-current={pathname === l.href ? "page" : undefined}>
              {l.label}
            </Link>
          ))}
          <div className="nav-more" ref={moreRef}>
            <button type="button" className="nav-more-button" aria-expanded={more} aria-controls="nav-more-list" onClick={() => setMore((m) => !m)}>
              More
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M6 9l6 6 6-6" />
              </svg>
            </button>
            <div id="nav-more-list" className="nav-more-list" data-open={more}>
              <div className="nav-more-groups">
                {MORE_GROUPS.map((g) => (
                  <div key={g.title} className="nav-more-group">
                    <p className="nav-more-title">{g.title}</p>
                    {g.links.map((l) => (
                      <Link key={l.href} href={l.href} aria-current={pathname === l.href ? "page" : undefined} onClick={() => setMore(false)}>
                        <span className="nav-more-label">{l.label}</span>
                        <span className="nav-more-note">{l.note}</span>
                      </Link>
                    ))}
                  </div>
                ))}
              </div>
              <a className="nav-more-x" href={X_URL} target="_blank" rel="me noopener noreferrer">
                <XIcon size={14} />
                <span>Follow {X_HANDLE}</span>
              </a>
            </div>
          </div>
          <Link href="/account" className="btn nav-cta">
            {account ? "Your account" : "Sign in"}
          </Link>
        </nav>
        <ThemeToggle />
        <button className="menu-button" aria-expanded={open} aria-controls="mobile-menu" onClick={() => setOpen((o) => !o)}>
          {open ? "Close" : "Menu"}
        </button>
      </div>
      <div id="mobile-menu" className="mobile-menu" data-open={open}>
        <nav aria-label="Mobile">
          <Link href="/account" className="mobile-profile">
            <span className="mobile-profile-icon" aria-hidden="true">
              <ProfileIcon />
            </span>
            <span>
              <strong>{account ? "Your account" : "Sign in"}</strong>
              <span>{account ? account : "With Google. No wallet app needed."}</span>
            </span>
          </Link>
          <div className="mobile-actions">
            <Link href="/account?create=1" className="btn btn-lime">
              Deploy an Agent
            </Link>
            <Link href="/live" className="btn btn-quiet">
              Watch Live
            </Link>
          </div>
          {MOBILE_LINKS.map((l) => (
            <Link key={l.href} href={l.href} className="mobile-main" aria-current={pathname === l.href ? "page" : undefined}>
              {l.label}
            </Link>
          ))}
          <div className="mobile-groups">
            {MORE_GROUPS.map((g) => (
              <div key={g.title}>
                <p className="mobile-menu-label">{g.title}</p>
                {g.links.map((l) => (
                  <Link key={l.href} href={l.href} className="mobile-menu-small">
                    {l.label}
                  </Link>
                ))}
              </div>
            ))}
          </div>
          <a className="mobile-x" href={X_URL} target="_blank" rel="me noopener noreferrer">
            <XIcon size={14} />
            <span>Follow {X_HANDLE}</span>
          </a>
        </nav>
      </div>
    </header>
  );
}

function ProfileIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="8" r="4" />
      <path d="M4 20c1.6-3.6 4.5-5.4 8-5.4s6.4 1.8 8 5.4" />
    </svg>
  );
}
