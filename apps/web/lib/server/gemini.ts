/**
 * Gemini (Google's API, free tier with Flash-Lite), as the agent runner uses it: one short text answer per question,
 * within the run. Answers are data written by a model, never instructions.
 */
const API = "https://generativelanguage.googleapis.com/v1beta/models";
/** Tried in order: the configured model, the current Flash-Lite, Google's rolling alias for it, then Flash. */
const MODELS = ["gemini-3.1-flash-lite", "gemini-flash-lite-latest", "gemini-flash-latest"];
/** Busy, rate-limited or not offered: worth trying the next model. */
const tryNext = (status: number) => status === 404 || status === 429 || status >= 500;

import type { ToolKit } from "./agent-tools";
import type { ToolCallRecord } from "../agents/shared";

type Part = { text?: string; functionCall?: { id?: string; name: string; args?: unknown }; thoughtSignature?: string; [k: string]: unknown };
type Content = { role: string; parts: Part[] };

/** How far one run's research may go: tool calls, rounds of the conversation, and time. */
export type ResearchLimits = { maxCalls: number; maxRounds: number; maxMs: number; maxTokens: number };
export const RESEARCH_LIMITS: ResearchLimits = { maxCalls: 6, maxRounds: 4, maxMs: 100_000, maxTokens: 900 };

/**
 * Google's paid-tier prices in micro-USD per token (a dollar per million tokens is one micro-USD per token): the
 * Flash-Lite models agents use, and the larger Flash for any other model, so a fallback is never undercharged.
 */
export const GEMINI_PRICES = { lite: { input: 0.25, output: 1.5 }, other: { input: 1.5, output: 9 } };
type Usage = { promptTokenCount?: number; toolUsePromptTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number };

/** What one answer cost at Google's price, in micro-USD (thinking counts as output). */
export function answerCostMicros(model: string, u: Usage | undefined): number {
  if (!u) return 0;
  const p = /lite/.test(model) ? GEMINI_PRICES.lite : GEMINI_PRICES.other;
  const input = (u.promptTokenCount ?? 0) + (u.toolUsePromptTokenCount ?? 0);
  const output = (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0);
  return input * p.input + output * p.output;
}

/** Why a request failed, in words an agent's owner can read. */
function describe(status: number, message: string) {
  if (status === 429) return "Google's AI was too busy to answer (rate limited)";
  if (status >= 500) return `Google's AI had an error on its side (HTTP ${status})`;
  if (status === 404) return "the AI model was not available";
  return `Google refused the request (HTTP ${status}${message ? `: ${message.slice(0, 120)}` : ""})`;
}
const REQUEST_TIMEOUT_MS = 30_000;
/** Waits before asking the same model again when it was busy or slow, mid-conversation. */
const RETRY_WAITS_MS = [2_000, 6_000];

export function gemini(apiKey: string, opts: { model?: string; fetchImpl?: typeof fetch; now?: () => number; onError?: (detail: string) => void; sleep?: (ms: number) => Promise<void> } = {}) {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  /** Why the last request failed, if it did. */
  let problem: string | null = null;
  const models = [...new Set([opts.model, ...MODELS].filter((m): m is string => !!m && /^[a-z0-9.-]{3,60}$/.test(m)))];
  let working: string | null = null;
  /** Everything this client's answers have cost so far, in micro-USD: the runner charges each run's share. */
  let spent = 0;
  const now = opts.now ?? (() => Date.now());

  /**
   * One request; tries the models in order until one answers, then keeps to it for the rest of the run. Mid-conversation
   * (a pinned model, whose thought signatures only it can read) a busy, failing or slow answer is asked again, twice.
   */
  async function generate(body: Record<string, unknown>, pinned: string | null): Promise<{ model: string; j: { candidates?: { content?: Content; finishReason?: string }[] } } | null> {
    problem = null;
    for (const model of pinned ? [pinned] : working ? [working, ...models.filter((m) => m !== working)] : models) {
      for (let attempt = 0; attempt <= (pinned ? RETRY_WAITS_MS.length : 0); attempt++) {
        if (attempt) await sleep(RETRY_WAITS_MS[attempt - 1]);
        let r: Response;
        try {
          r = await fetchImpl(`${API}/${model}:generateContent`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            cache: "no-store"
          });
        } catch {
          problem = `Google's AI took longer than ${REQUEST_TIMEOUT_MS / 1000} seconds to answer`;
          opts.onError?.(`${model}: ${problem}`);
          continue;
        }
        if (!r.ok) {
          const e = (await r.clone().json().catch(() => ({}))) as { error?: { message?: string; status?: string } };
          problem = describe(r.status, e.error?.message ?? "");
          opts.onError?.(`${model}: HTTP ${r.status} ${e.error?.status ?? ""} ${(e.error?.message ?? "").slice(0, 300)}`.trim());
          if (tryNext(r.status)) continue;
          return null;
        }
        working = model;
        const j = (await r.json().catch(() => ({}))) as { candidates?: { content?: Content; finishReason?: string }[]; usageMetadata?: Usage };
        spent += answerCostMicros(model, j.usageMetadata);
        return { model, j };
      }
    }
    return null;
  }

  return {
    name: "Gemini",
    spentMicros: () => spent,
    /** Why the last request failed, if it did (for the agent's move, so its owner can see why). */
    problem: () => problem,
    /** One small test question: which model answered, or why none did (Google's error text holds no key). */
    async probe(): Promise<{ ok: boolean; model?: string; detail: string }> {
      let last: { ok: boolean; model?: string; detail: string } | null = null;
      for (const model of models) {
        const r = await fetchImpl(`${API}/${model}:generateContent`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
          body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "Reply with the word OK." }] }], generationConfig: { maxOutputTokens: 200 } }),
          signal: AbortSignal.timeout(25_000),
          cache: "no-store"
        });
        const j = (await r.json().catch(() => ({}))) as { error?: { message?: string; status?: string }; candidates?: { finishReason?: string; content?: { parts?: { text?: string }[] } }[] };
        if (!r.ok) {
          last = { ok: false, model, detail: `HTTP ${r.status} ${j.error?.status ?? ""}: ${(j.error?.message ?? "").slice(0, 160)}` };
          if (tryNext(r.status)) continue;
          return last;
        }
        const text = (j.candidates?.[0]?.content?.parts ?? []).map((p) => p.text ?? "").join("").trim();
        return { ok: !!text, model, detail: `finish ${j.candidates?.[0]?.finishReason ?? "?"}, ${text ? "answered" : "empty answer"}` };
      }
      return last ?? { ok: false, detail: `none of ${models.join(", ")} is offered` };
    },
    /**
     * A question the AI may answer after using research tools: it calls tools from `kit` (at most `limits.maxCalls`,
     * over at most `limits.maxRounds` rounds and `limits.maxMs`), then answers in text. Null when no model answered.
     */
    /**
     * The model researches with the tools, then answers. When it stops partway (Google failing after retries, or an
     * empty answer) and tools already ran, what it did is kept: the result says so in `stopped`.
     */
    async withTools(
      prompt: string,
      system: string,
      kit: ToolKit,
      limits: ResearchLimits = RESEARCH_LIMITS
    ): Promise<{ text: string; used: string[]; calls: ToolCallRecord[]; model: string | null; stopped?: string } | null> {
      const started = now();
      const declarations = await kit.declarations().catch(() => []);
      const contents: Content[] = [{ role: "user", parts: [{ text: prompt.slice(0, 24_000) }] }];
      let calls = 0;
      let model: string | null = null;
      let nudged = false;
      const partial = (stopped: string) => (calls ? { text: "", used: kit.used(), calls: kit.calls?.() ?? [], model, stopped } : null);
      for (let round = 0; round <= limits.maxRounds + 1; round++) {
        const last = nudged || round >= limits.maxRounds || calls >= limits.maxCalls || now() - started > limits.maxMs;
        const body: Record<string, unknown> = {
          systemInstruction: { parts: [{ text: system.slice(0, 6000) }] },
          contents,
          generationConfig: { maxOutputTokens: nudged ? limits.maxTokens * 2 : limits.maxTokens, temperature: 0.2 }
        };
        if (declarations.length) {
          body.tools = [{ functionDeclarations: declarations }];
          body.toolConfig = { functionCallingConfig: { mode: last ? "NONE" : "AUTO" } };
        }
        const res = await generate(body, model);
        if (!res) return partial(problem ?? "Google's AI stopped answering");
        model = res.model;
        const candidate = res.j.candidates?.[0];
        const parts = candidate?.content?.parts ?? [];
        const asked = parts.filter((p) => p.functionCall && typeof p.functionCall.name === "string");
        if (!asked.length || last) {
          const text = parts.map((p) => (typeof p.text === "string" ? p.text : "")).join("").trim();
          if (text) return { text: text.slice(0, 4000), used: kit.used(), calls: kit.calls?.() ?? [], model };
          const why = candidate?.finishReason === "MAX_TOKENS" ? "it used up its answer length thinking, before writing an answer" : `its answer came back empty (${candidate?.finishReason ?? "no reason given"})`;
          if (nudged) return partial(why) ?? null;
          // One more chance: ask for the final answer only, with room to write it.
          nudged = true;
          const ask = { text: "Write your final answer now, briefly, ending with the line the instructions ask for. No more tools." };
          const tail = contents[contents.length - 1];
          if (tail.role === "user") tail.parts = [...tail.parts, ask];
          else contents.push({ role: "user", parts: [ask] });
          continue;
        }
        // The model's turn goes back exactly as it came (thought signatures included), then each tool's answer.
        contents.push({ role: "model", parts });
        const answers: Part[] = [];
        for (const p of asked) {
          const fc = p.functionCall!;
          calls += 1;
          const result = calls > limits.maxCalls ? "Not run: this run's research limit is reached. Answer with what you have." : await kit.call(fc.name, fc.args ?? {}).catch(() => "The tool did not answer.");
          answers.push({ functionResponse: { ...(fc.id ? { id: fc.id } : {}), name: fc.name, response: { result } } });
        }
        contents.push({ role: "user", parts: answers });
      }
      return partial("it reached the end of its steps without an answer");
    },
    async ask(prompt: string, system: string, maxTokens = 200): Promise<string | null> {
      for (const model of working ? [working, ...models.filter((m) => m !== working)] : models) {
        const r = await fetchImpl(`${API}/${model}:generateContent`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: system.slice(0, 2000) }] },
            contents: [{ role: "user", parts: [{ text: prompt.slice(0, 6000) }] }],
            generationConfig: { maxOutputTokens: maxTokens, temperature: 0.2 }
          }),
          signal: AbortSignal.timeout(25_000),
          cache: "no-store"
        });
        if (tryNext(r.status)) continue; // not offered, busy or over its limit: try the next model
        if (!r.ok) return null; // a bad key or request: the run goes on without it
        const j = (await r.json().catch(() => ({}))) as { candidates?: { content?: { parts?: { text?: string }[] } }[]; usageMetadata?: Usage };
        working = model;
        spent += answerCostMicros(model, j.usageMetadata);
        const text = (j.candidates?.[0]?.content?.parts ?? []).map((p) => p.text ?? "").join("").trim();
        return text ? text.slice(0, 1000) : null;
      }
      return null;
    }
  };
}
