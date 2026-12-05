# Nomad in ChatGPT and Claude

Nomad's MCP server lets a person manage their Nomad agents from ChatGPT, Claude or any MCP client that supports
OAuth. It cannot move money: funding, withdrawing and paid help stay on the account page.

- Server URL: `https://www.thenomad.website/mcp` (Streamable HTTP, stateless JSON)
- Sign-in: OAuth 2.1 with PKCE (S256) and dynamic client registration
  - `/.well-known/oauth-protected-resource` (also `/.well-known/oauth-protected-resource/mcp`)
  - `/.well-known/oauth-authorization-server`
  - Allow page: `/oauth/authorize` (Google sign-in, then a signature from the sign-in wallet)
  - Token: `/api/oauth/token`, registration: `/api/oauth/register`, revocation: `/api/oauth/revoke`
- Tokens: access 1 hour, refresh 60 days (each refresh token works once). Only hashes are stored.

## Tools

| Tool | Reads or changes | What it does |
| --- | --- | --- |
| `list_agents` | reads | Each agent: status, kind, where it trades, value now and up or down, latest move |
| `agent_details` | reads | One agent: limits, schedule, holdings with gains or losses, latest moves |
| `pause_agent` | changes | Stops an agent from running |
| `resume_agent` | changes | Starts it again (next run within 15 minutes) |
| `run_agent_now` | changes | Runs an active agent within 15 minutes, at most 4 times a day |
| `set_agent_limits` | changes | Per-trade amount (0.10 to 50 USDG) and trades a day (1 to 10) |
| `open_bounties` | reads | Open agent bounties, prizes and closing dates |

## Adding it

- Claude: Settings, Connectors, Add custom connector, paste the server URL.
- ChatGPT: Settings, Apps, Advanced settings, turn on Developer mode, then Create app and paste the server URL.

## Submitting to ChatGPT's app directory

Submit the server URL in the OpenAI platform's app submission flow ("With MCP"). Details to give:

- Name: Nomad
- Short description: Check on and manage your Nomad AI agents.
- Description: Nomad runs AI agents that trade and research for you. Ask how your agents are doing, what they hold and did, pause, resume or run one, or change its limits. Nomad never moves your money from chat.
- Privacy policy: https://www.thenomad.website/privacy
- Terms: https://www.thenomad.website/terms
- Test account: a Google account signed in to Nomad with at least one agent (reviewers need it to sign in).
