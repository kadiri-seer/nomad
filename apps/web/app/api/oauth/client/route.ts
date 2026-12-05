/** For the Allow page: which app is asking, and whether its return address is one it registered. */
import { json } from "@/lib/server/account-routes";
import { oauthRedis } from "@/lib/server/mcp-env";
import { getClient } from "@/lib/server/oauth";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const q = new URL(req.url).searchParams;
  const r = oauthRedis();
  const c = r ? await getClient(r, q.get("client_id") ?? "") : null;
  if (!c) return json({ error: "This app isn't registered with Nomad. Start again from the app." }, 404);
  return json({ name: c.name, redirectOk: c.redirectUris.includes(q.get("redirect_uri") ?? "") });
}
