/** A badge for a project's own docs: "Add with Nomad", linking to its listing page. */
import { redisFromEnv } from "@/lib/redis";
import { listingStore } from "@/lib/server/listings";

export const dynamic = "force-dynamic";

export async function GET(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const redis = redisFromEnv();
  const l = redis ? await listingStore(redis).get(decodeURIComponent(id)).catch(() => null) : null;
  const right = !l ? "not listed" : l.status === "listed" ? "any agent app" : "check failing";
  const color = !l || l.status !== "listed" ? "#7a8394" : "#2f55d4";
  const left = "Add with Nomad";
  const lw = 104;
  const rw = 8 + right.length * 7;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${lw + rw}" height="20" role="img" aria-label="${left}: ${right}"><title>${left}: ${right}</title><rect width="${lw}" height="20" fill="#1b2233"/><rect x="${lw}" width="${rw}" height="20" fill="${color}"/><g fill="#fff" font-family="Verdana,DejaVu Sans,sans-serif" font-size="11"><text x="8" y="14">${left}</text><text x="${lw + 6}" y="14">${right}</text></g></svg>`;
  return new Response(svg, { headers: { "content-type": "image/svg+xml", "cache-control": "public, max-age=600" } });
}
