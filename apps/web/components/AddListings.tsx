"use client";
/** The Add pages: projects' tools that one line sets up in every agent app, and the form a project lists itself with. */
import Link from "next/link";
import { useEffect, useState } from "react";

type Summary = { id: string; name: string; description: string; domain: string; website: string; kind: "hosted" | "npm" | "openapi"; tools: number; money: number; needsKey: boolean; agents: boolean; status: "listed" | "failing"; checkedAt: number; page: string };
type Full = {
  manifest: { id: string; name: string; description: string; website: string; docs?: string; key?: { env: string; where?: string; optional?: boolean }; server: { url: string } | { package: string; version: string } | { openapi: string }; tools: { name: string; does: string; money?: boolean }[]; skill?: string };
  domain: string;
  checkedAt: number;
  addedAt: number;
  status: "listed" | "failing";
  problem?: string;
  checks: { kind: "hosted" | "npm" | "openapi"; server?: "answers" | "needs-key"; found?: string[]; undeclared?: string[]; npm?: { integrity: string | null }; skill?: { bytes: number }; openapi?: { base: string; title: string; operations: number; read: string[] } };
  summary: Summary & { money: number };
};

const APPS = "Claude Code, Codex, Cursor, Gemini CLI, OpenClaw, Hermes and the Claude desktop app";
const day = (t: number) => new Date(t).toISOString().slice(0, 10);

function Copy({ text, label = "Copy" }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  return (
    <button type="button" className="acct-quiet" onClick={() => navigator.clipboard?.writeText(text).then(() => setDone(true))}>
      {done ? "Copied" : label}
    </button>
  );
}

export function AddHome() {
  const [list, setList] = useState<Summary[] | null>(null);
  useEffect(() => {
    fetch("/api/listings", { cache: "no-store" })
      .then((r) => r.json())
      .then((j) => setList(((j.listings ?? []) as Summary[]).filter((l) => l.status === "listed")))
      .catch(() => setList([]));
  }, []);
  return (
    <>
      <section className="live-section">
        <h2 className="live-h">Listed projects</h2>
        {!list ? (
          <p className="muted">Loading...</p>
        ) : !list.length ? (
          <p className="muted">No project has listed itself yet. Be the first: the steps are below.</p>
        ) : (
          <ul className="add-list">
            {list.map((l) => (
              <li key={l.id}>
                <Link href={`/add/${l.id}`}>
                  <strong>{l.name}</strong>
                  <span className="muted">{l.domain}</span>
                </Link>
                <p>{l.description}</p>
                <p className="muted add-tags">
                  {l.kind === "hosted" ? "Hosted" : l.kind === "openapi" ? "Straight from its API" : "Runs on your computer"} · {l.tools} tool{l.tools === 1 ? "" : "s"}
                  {l.money ? ` · ${l.money} checked by Nomad Guard` : ""}
                  {l.needsKey ? " · Needs a key" : ""}
                </p>
              </li>
            ))}
          </ul>
        )}
      </section>
      <ListForm />
    </>
  );
}

function ListForm() {
  const [domain, setDomain] = useState("");
  const [busy, setBusy] = useState(false);
  const [res, setRes] = useState<{ ok: true; id: string } | { ok: false; problems: string[] } | null>(null);
  const submit = async () => {
    setBusy(true);
    setRes(null);
    try {
      const r = await fetch("/api/listings", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ domain }) });
      const j = await r.json();
      setRes(r.ok ? { ok: true, id: j.listing.id } : { ok: false, problems: j.problems ?? [j.error ?? "That didn't go through."] });
    } catch {
      setRes({ ok: false, problems: ["Nomad didn't answer. Try again."] });
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="live-section" id="list">
      <h2 className="live-h">List your project</h2>
      <ol className="add-steps">
        <li>
          Write a <code>nomad.json</code>: your tools, where they run, the key they need and which ones move money. <Link href="/docs/add">The format</Link>.
        </li>
        <li>
          Serve it at <code>https://your-domain/.well-known/nomad.json</code>. That shows the project is yours. Check it first with <code>npx thenomad listing check nomad.json</code>.
        </li>
        <li>Give your domain below. Nomad checks the file and lists it, then checks it again every day.</li>
      </ol>
      <form
        className="score-search"
        onSubmit={(e) => {
          e.preventDefault();
          if (domain.trim()) submit();
        }}
      >
        <input className="acct-input" value={domain} onChange={(e) => setDomain(e.target.value)} placeholder="your-domain.xyz" aria-label="Your project's domain" />
        <button type="submit" className="btn btn-lime" disabled={busy || !domain.trim()}>
          {busy ? "Checking..." : "Check and list"}
        </button>
      </form>
      {res?.ok && (
        <p>
          Listed. Its page: <Link href={`/add/${res.id}`}>thenomad.website/add/{res.id}</Link>
        </p>
      )}
      {res && !res.ok && (
        <div className="acct-warn">
          <p>Not listed yet:</p>
          <ul>
            {res.problems.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

export function ListingView({ id }: { id: string }) {
  const [l, setL] = useState<Full | null | "missing">(null);
  useEffect(() => {
    fetch(`/api/listings/${encodeURIComponent(id)}`, { cache: "no-store" })
      .then(async (r) => (r.ok ? ((await r.json()) as Full) : "missing"))
      .then(setL)
      .catch(() => setL("missing"));
  }, [id]);
  if (!l) return <p className="muted">Loading...</p>;
  if (l === "missing") return <p className="muted">Nothing is listed as &quot;{id}&quot; on Nomad.</p>;
  const m = l.manifest;
  const line = `npx thenomad add ${m.id}`;
  const badge = `[![Add with Nomad](https://www.thenomad.website/api/listings/${m.id}/badge)](https://www.thenomad.website/add/${m.id})`;
  const money = l.checks.openapi ? m.tools.filter((t) => !l.checks.openapi!.read.includes(t.name)) : m.tools.filter((t) => t.money || !isRead(t));
  return (
    <>
      <p className="label">Add to every agent app</p>
      <h1 className="ai-title">{m.name}</h1>
      <p className="lede ai-lede">{m.description}</p>
      <p className="muted">
        Listed by <a href={m.website}>{l.domain}</a> itself and checked automatically by Nomad on {day(l.checkedAt)}. Nomad hasn&apos;t reviewed it by hand.
      </p>
      {l.status === "failing" && <p className="acct-warn">Its last check didn&apos;t pass, so it can&apos;t be added until it does: {l.problem}</p>}

      <section className="live-section">
        <h2 className="live-h">Add it</h2>
        <div className="add-line">
          <code>{line}</code>
          <Copy text={line} />
        </div>
        <p className="muted">
          Sets it up in every app it finds on your computer: {APPS}. {m.key ? `It needs a key${m.key.where ? ` from ${new URL(m.key.where).hostname}` : ""}: Nomad asks for it once and keeps it on your computer, never in an app's settings.` : "No key needed."} Remove it with <code>npx thenomad remove {m.id}</code>.
        </p>
      </section>

      <section className="live-section">
        <h2 className="live-h">Its tools</h2>
        <ul className="add-tools">
          {m.tools.map((t) => (
            <li key={t.name}>
              <code>{t.name}</code> <span>{t.does}</span>
              {money.includes(t) && <span className="muted"> · checked by Nomad Guard</span>}
            </li>
          ))}
        </ul>
        <p className="muted">Tools that can move money start behind Nomad Guard: each call is checked against your limits first, and transfers and withdrawals are refused unless you allow them.</p>
      </section>

      <section className="live-section">
        <h2 className="live-h">What Nomad checked</h2>
        <ul className="add-tools">
          <li>nomad.json is served from {l.domain} and every address in it is on that domain.</li>
          <li>No keys or secrets in it{m.skill ? " or in its skill" : ""}, and Venin found no planted instructions.</li>
          {l.checks.kind === "npm" && "package" in m.server && <li>npm has {m.server.package}@{m.server.version}: that exact version is what gets added.</li>}
          {l.checks.kind === "openapi" && l.checks.openapi && (
            <li>
              Its OpenAPI file is served from {l.domain}, and its API at {new URL(l.checks.openapi.base).hostname}. {m.tools.length} of its {l.checks.openapi.operations} operations are offered. Nomad serves them on your computer from the copy it checked, and your key goes only to the API.
            </li>
          )}
          {l.checks.kind === "hosted" && <li>{l.checks.server === "needs-key" ? "Its server answers and asks for a key." : `Its server answers with the ${l.checks.found?.length ?? 0} tools listed${l.checks.undeclared?.length ? ` (and ${l.checks.undeclared.length} more, which Nomad Guard checks by name)` : ""}.`}</li>}
          <li>It is checked again every day.</li>
        </ul>
      </section>

      <section className="live-section">
        <h2 className="live-h">For {m.name}&apos;s docs</h2>
        <div className="add-line">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={`/api/listings/${m.id}/badge`} alt="Add with Nomad" height={20} />
          <Copy text={badge} label="Copy the badge" />
        </div>
      </section>
    </>
  );
}

/** Mirrors readTools in packages/migration/src/listing.ts for display: Nomad Guard has the final say. */
const MONEYISH = /(swap|buy|sell|trade|order|pay|stake|unstake|lend|borrow|repay|mint|burn|deposit|withdraw|transfer|send|bet|wager|bid|launch|open_?position|close_?position|place|execute|sign|approve|claim|bridge|redeem|fund|tip|donate|purchase|checkout|hire)/i;
const RISKY = /(withdraw|transfer|send|export|reveal|private_?key|seed|mnemonic|bridge)/i;
const isRead = (t: { name: string; money?: boolean }) => !t.money && !MONEYISH.test(t.name) && !RISKY.test(t.name);
