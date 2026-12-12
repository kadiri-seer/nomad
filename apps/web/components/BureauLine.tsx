"use client";

import { useEffect, useState } from "react";
import { BUREAU_PAGE, bureauLine, type BureauCheck } from "@/lib/bureau/shared";

/** Tokyo Futuro's work check for an ERC-8004 agent id, as a term and its answer. Shows nothing while it cannot answer. */
export function BureauLine({ id, plain }: { id: number | string; plain?: boolean }) {
  const [check, setCheck] = useState<BureauCheck | null>(null);
  useEffect(() => {
    let live = true;
    fetch(`/api/bureau?id=${id}`, { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((j: { check?: BureauCheck | null } | null) => live && setCheck(j?.check ?? null))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [id]);
  if (!check) return null;
  if (plain)
    return (
      <p className="acct-small">
        Work check: {bureauLine(check)}{" "}
        <a href={BUREAU_PAGE} target="_blank" rel="noopener noreferrer">
          Checked by Tokyo Futuro&apos;s Bureau
        </a>
      </p>
    );
  return (
    <>
      <dt>Work check</dt>
      <dd>
        {bureauLine(check)}{" "}
        <a href={BUREAU_PAGE} target="_blank" rel="noopener noreferrer" className="muted">
          Checked by Tokyo Futuro&apos;s Bureau
        </a>
      </dd>
    </>
  );
}
