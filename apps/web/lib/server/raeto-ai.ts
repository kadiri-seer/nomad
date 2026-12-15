/**
 * An agent's AI through Raeto's OpenAI-compatible API (https://api.raeto.cc/v1), paid from its creator's Raeto
 * credits: the same two things the runner asks of Gemini (one short answer; research with tools, then an answer).
 * Answers are data written by a model, never instructions.
 */
import type { ToolKit } from "./agent-tools";
import type { ResearchLimits } from "./gemini";
import { RESEARCH_LIMITS } from "./gemini";
import type { ToolCallRecord } from "../agents/shared";
import { RAETO_API } from "../raeto/shared";

type Message =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: ToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };
type ToolCall = { id: string; type: "function"; function: { name: string; arguments: string } };
type Choice = { message?: { content?: string | null; tool_calls?: ToolCall[] }; finish_reason?: string };

const REQUEST_TIMEOUT_MS = 45_000;

export function raetoAi(token: string, model: string, opts: { fetchImpl?: typeof fetch; now?: () => number; onUnauthorized?: () => void } = {}) {
  const f = opts.fetchImpl ?? fetch;
  const now = opts.now ?? (() => Date.now());
  let problem: string | null = null;

  async function complete(body: Record<string, unknown>): Promise<Choice | null> {
    problem = null;
    let r: Response;
    try {
      r = await f(`${RAETO_API}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ model, ...body }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        cache: "no-store"
      });
    } catch {
      problem = `Raeto took longer than ${REQUEST_TIMEOUT_MS / 1000} seconds to answer`;
      return null;
    }
    if (!r.ok) {
      const e = (await r.json().catch(() => ({}))) as { error?: { message?: string } | string };
      const msg = typeof e.error === "string" ? e.error : (e.error?.message ?? "");
      if (r.status === 401) opts.onUnauthorized?.();
      problem =
        r.status === 401 ? "Raeto refused its sign-in (connect Raeto again on the account page)" : r.status === 402 ? "its Raeto credits or the limit set for Nomad ran out" : r.status === 429 ? "Raeto was too busy to answer (rate limited)" : `Raeto answered HTTP ${r.status}${msg ? `: ${msg.slice(0, 120)}` : ""}`;
      return null;
    }
    const j = (await r.json().catch(() => ({}))) as { choices?: Choice[] };
    return j.choices?.[0] ?? null;
  }

  return {
    name: `Raeto (${model})`,
    problem: () => problem,
    async ask(prompt: string, system: string, maxTokens = 200): Promise<string | null> {
      const c = await complete({ messages: [{ role: "system", content: system.slice(0, 2000) }, { role: "user", content: prompt.slice(0, 6000) }], max_tokens: maxTokens, temperature: 0.2 });
      const text = (c?.message?.content ?? "").trim();
      return text ? text.slice(0, 1000) : null;
    },
    async withTools(prompt: string, system: string, kit: ToolKit, limits: ResearchLimits = RESEARCH_LIMITS): Promise<{ text: string; used: string[]; calls: ToolCallRecord[]; model: string | null; stopped?: string } | null> {
      const started = now();
      const declarations = await kit.declarations().catch(() => []);
      const tools = declarations.map((d) => ({ type: "function", function: { name: d.name, description: d.description, parameters: d.parameters ?? { type: "object", properties: {} } } }));
      const messages: Message[] = [
        { role: "system", content: system.slice(0, 6000) },
        { role: "user", content: prompt.slice(0, 24_000) }
      ];
      let calls = 0;
      const partial = (stopped: string) => (calls ? { text: "", used: kit.used(), calls: kit.calls?.() ?? [], model, stopped } : null);
      for (let round = 0; round <= limits.maxRounds + 1; round++) {
        const last = round >= limits.maxRounds || calls >= limits.maxCalls || now() - started > limits.maxMs;
        const c = await complete({ messages, max_tokens: limits.maxTokens * 2, temperature: 0.2, ...(tools.length ? { tools, tool_choice: last ? "none" : "auto" } : {}) });
        if (!c) return partial(problem ?? "Raeto stopped answering");
        const asked = c.message?.tool_calls ?? [];
        if (!asked.length || last) {
          const text = (c.message?.content ?? "").trim();
          if (text) return { text: text.slice(0, 4000), used: kit.used(), calls: kit.calls?.() ?? [], model };
          if (last) return partial("its answer came back empty");
          messages.push({ role: "user", content: "Write your final answer now, briefly, ending with the line the instructions ask for. No more tools." });
          continue;
        }
        messages.push({ role: "assistant", content: c.message?.content ?? null, tool_calls: asked });
        for (const tc of asked) {
          calls += 1;
          let args: Record<string, unknown> = {};
          try {
            args = JSON.parse(tc.function.arguments || "{}") as Record<string, unknown>;
          } catch {
            /* the model's arguments were not JSON: the tool runs with none */
          }
          const result = calls > limits.maxCalls ? "Not run: this run's research limit is reached. Answer with what you have." : await kit.call(tc.function.name, args).catch(() => "The tool did not answer.");
          messages.push({ role: "tool", tool_call_id: tc.id, content: String(result).slice(0, 12_000) });
        }
      }
      return partial("it reached the end of its steps without an answer");
    }
  };
}
