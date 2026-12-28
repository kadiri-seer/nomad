/** A small SVG badge with an agent's Nomad Score, for READMEs and sites. */
import { agentEnv } from "@/lib/server/agent-api";
import { lookupScore } from "@/lib/server/score";

export const dynamic = "force-dynamic";

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

export async function GET(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  const env = agentEnv();
  const { id } = await ctx.params;
  const r = env ? await lookupScore(env.store, env.redis, decodeURIComponent(id).slice(0, 80)).catch(() => null) : null;
  const right = !r ? "unknown" : "private" in r ? "private" : r.card.value === null ? "new" : `${r.card.value} ${r.card.band}`;
  const color = !r || "private" in r || r.card.value === null ? "#7a8394" : r.card.value >= 800 ? "#1f9d55" : r.card.value >= 650 ? "#2f55d4" : r.card.value >= 500 ? "#b7791f" : "#c53030";
  const left = "Nomad Score";
  const lw = 88;
  const rw = Math.max(48, 8 + right.length * 7);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${lw + rw}" height="20" role="img" aria-label="${esc(`${left}: ${right}`)}"><title>${esc(`${left}: ${right}`)}</title><rect width="${lw}" height="20" fill="#1b2233"/><rect x="${lw}" width="${rw}" height="20" fill="${color}"/><g fill="#fff" font-family="Verdana,DejaVu Sans,sans-serif" font-size="11"><text x="8" y="14">${left}</text><text x="${lw + 6}" y="14">${esc(right)}</text></g></svg>`;
  return new Response(svg, { headers: { "content-type": "image/svg+xml", "cache-control": "public, max-age=600" } });
}
