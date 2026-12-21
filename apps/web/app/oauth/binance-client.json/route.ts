/** Nomad's client metadata document for Binance's sign-in: its URL is Nomad's client id there. */
import { bnClientDocument } from "@/lib/server/binance-account";
import { WEBSITE } from "@/lib/site";

export const dynamic = "force-dynamic";

export function GET() {
  return Response.json(bnClientDocument(process.env.NOMAD_SITE_URL?.trim() || WEBSITE), { headers: { "cache-control": "public, max-age=3600" } });
}
