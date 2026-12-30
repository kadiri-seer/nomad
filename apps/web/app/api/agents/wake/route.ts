/**
 * Vercel's own schedule (vercel.json, every 15 minutes) calls this to run the agents that are due. GitHub's schedule
 * (/api/agents/tick) stays as a backup; a shared lock keeps the two from running at once.
 *
 * A run here only does what the schedule asks anyway: it runs agents whose time has come, within the same limits.
 * When CRON_SECRET is set, Vercel sends it and it is required. Without it, any caller can at most start one run every
 * 10 minutes, so calling it early or often changes nothing.
 */
import { json } from "@/lib/server/account-routes";
import { agentEnv, nomadAiHyperliquid, runnerDeps } from "@/lib/server/agent-api";
import { tick } from "@/lib/server/runner";
import { robinhoodAccounts } from "@/lib/server/robinhood-account";
import { noteRun } from "@/lib/server/agent-health";
import { bountyEnv } from "@/lib/server/bounty-env";
import { telegramMorning, telegramReady } from "@/lib/server/telegram-env";
import { liveAgents } from "@/lib/server/live";
import { reputationChain, writeScores } from "@/lib/server/score";
import { recheckListings } from "@/lib/server/listings";
import { veninCheck } from "@/lib/server/venin-check";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

async function wake(req: Request) {
  const secret = process.env.CRON_SECRET?.trim();
  if (secret && req.headers.get("authorization") !== `Bearer ${secret}`) return json({ error: "Not the schedule." }, 401);
  const env = agentEnv();
  if (!env) return json({ ran: 0, note: "Agents are not switched on on this site yet." });
  // At most one run every 10 minutes from here, whoever calls.
  if (!(await env.store.lock("agent-wake", 600))) return json({ ran: 0, note: "Ran recently." });
  if (!(await env.store.lock("agent-tick", 290))) return json({ ran: 0, note: "Another run is in progress." });
  try {
    await noteRun(env.store, "vercel");
    const deps = runnerDeps(env);
    const ran = await tick(deps, 230_000);
    // Nomad AI's own Hyperliquid trading, when its time has come. Never fails the schedule.
    await nomadAiHyperliquid(env, deps).catch(() => undefined);
    // Once a day: linked accounts' morning summary in Telegram (a daily lock keeps it to one, whichever schedule runs).
    await telegramMorning(env.redis).catch(() => 0);
    await telegramReady(env.redis).catch(() => undefined);
    // Bounty news: a bounty closed (its sponsor can pick), or its winners are out (everyone who handed in hears).
    await bountyEnv()?.news((key, seconds) => env.store.lock(key, seconds)).catch(() => 0);
    // Robinhood sign-ins last about a week: renew the ones near their end, so agents that run rarely keep them.
    // Nomad Score on chain: public agents' scores as ERC-8004 feedback, weekly or when a score moves. Never fails the schedule.
    // Listings are checked again every day, a few per run. Never fails the schedule.
    await recheckListings(env.redis, { venin: async (p, t) => (await veninCheck(p, t)).planted }).catch(() => 0);
    if (process.env.NOMAD_SCORE_ONCHAIN !== "off") await writeScores({ store: env.store, agents: () => liveAgents(env.store, env.redis), chain: reputationChain(env.secret) }).catch(() => 0);
    if (process.env.AGENT_ROBINHOOD !== "off") await robinhoodAccounts({ redis: env.redis, secret: env.secret }).keepAlive(5).catch(() => 0);
    return json({ ran: ran.length });
  } finally {
    await env.store.unlock("agent-tick");
  }
}

export const GET = wake;
export const POST = wake;
