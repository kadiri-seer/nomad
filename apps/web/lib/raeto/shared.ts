/**
 * Raeto (raeto.cc) for hosted agents: a creator connects their Raeto account (Raeto's own sign-in, with a spending
 * limit they choose there) and picks which agents run their AI through it, on which model. Those agents' AI is paid
 * from the creator's Raeto credits instead of their Nomad credits. Shared by the account page and the server.
 */
export const RAETO_API = "https://api.raeto.cc/v1";

/** The models a creator can pick for an agent, by Raeto's ids: Raeto's own routing first, then two small models. */
export const RAETO_MODELS: { id: string; label: string }[] = [
  { id: "raeto/auto:cheap", label: "Raeto auto, cheapest that fits" },
  { id: "raeto/auto", label: "Raeto auto" },
  { id: "openai/gpt-4o-mini", label: "GPT-4o mini" },
  { id: "anthropic/claude-haiku-5.5", label: "Claude Haiku 5.5" }
];
export const isRaetoModel = (m: unknown): m is string => typeof m === "string" && RAETO_MODELS.some((x) => x.id === m);

/** What a creator signs to connect or disconnect Raeto. */
export type RaetoAction = "connect" | "disconnect";
export const raetoMessage = (signer: string, action: RaetoAction, at: number) => `Nomad: ${action} Raeto for ${signer.toLowerCase()} at ${at}`;

/** What a creator signs (as an owner action on the agent) to run its AI through Raeto, or back on Nomad's. */
export const raetoAiAction = (model: string | null) => (model ? `run its ai through raeto on ${model}` : "run its ai on nomad's");
