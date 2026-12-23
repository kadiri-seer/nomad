/** Nomad's client metadata document for Public's sign-in: its URL is Nomad's client id there. */
import { pbClientDocument } from "@/lib/server/public-account";
import { WEBSITE } from "@/lib/site";

export const dynamic = "force-dynamic";

export function GET() {
  return Response.json(pbClientDocument(process.env.NOMAD_SITE_URL?.trim() || WEBSITE), { headers: { "cache-control": "public, max-age=3600" } });
}
