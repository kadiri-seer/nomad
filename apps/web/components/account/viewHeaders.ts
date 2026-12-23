/** Headers that show a status read comes from the account's own creator (signed with their sign-in wallet, no prompt). */
import { viewMessage } from "@/lib/agents/shared";
import type { Client } from "./types";

export async function viewHeaders(client: Client): Promise<Record<string, string>> {
  const at = Date.now();
  const signature = await client.owner.signMessage({ message: viewMessage(client.signer, at) });
  return { "x-nomad-signer": client.signer, "x-nomad-at": String(at), "x-nomad-signature": signature };
}
