# Add a project's tools to every agent app

A project describes its agent tools once, in a `nomad.json` served from its own domain. Nomad checks it and lists it at `thenomad.website/add/<id>`, and one line sets the tools up in every agent app on a person's computer.

## For people

```
npx thenomad add acme          set it up in every agent app found here
npx thenomad add acme --dry-run   see what it would change first
npx thenomad add acme --key    set or replace its key
npx thenomad add --update      bring everything you added up to its latest checked listing
npx thenomad remove acme       take it out of every app, with its skill and key
```

- It writes Claude Code, Codex, Cursor, Gemini CLI, OpenClaw, Hermes and the Claude desktop app (`--app` to choose), with a backup of every file it changes. It never replaces a server of the same name that Nomad didn't add.
- Every server starts through Nomad Guard. Tools the project declares as reads, whose names don't sound like money, go straight through; every other tool is checked against your Guard limits, and transfers and withdrawals are refused unless you allow them.
- A key is asked for once, without showing it, and kept in `~/.nomad/keys`, readable only by you. When an app starts the server, the guard passes it in the variable or header the project named. It is never written into an app's settings, printed or sent to Nomad.
- npm packages run at the exact version Nomad checked. A listing whose daily check fails can't be added until it passes again.
- `nomad guard off` leaves added tools alone; `nomad remove` takes them out.

## Any API, with its OpenAPI file

No MCP server is needed. Any API with an OpenAPI 3 file (JSON or YAML) works:

```
npx thenomad openapi tools https://api.example.com/openapi.json      the tools it gives
npx thenomad add --openapi https://api.example.com/openapi.json --id example
npx thenomad add --openapi ./openapi.yaml --only orders,get_price   just these operations or tags
```

- Each operation becomes a tool, named from its operationId. At most 60 per API; choose with `--only` for bigger ones.
- Nomad's command line serves them on your computer, through Nomad Guard, from a copy kept in `~/.nomad/openapi`. GET operations count as reads; everything else is checked against your limits, so writes wait until you allow them (`nomad guard allow`).
- Your key goes from your computer straight to the API, in the header, query parameter or bearer token its file names, and is cut from any answer that repeats it. It never reaches Nomad.
- APIs added this way are yours alone: not listed, and never sent to Nomad. `nomad add --update` reads them again from where they came from.

Projects can list an API the same way, with `"server": {"openapi": "https://their-domain/openapi.json"}` in their nomad.json. Nomad checks the file and keeps its hash, and `nomad add` refuses a copy that has changed since.

## Public APIs, by name

More than 2,000 public APIs from the APIs.guru OpenAPI Directory can be added by name (API definitions supplied by APIs.guru):

```
npx thenomad search weather
npx thenomad add stripe --only charges
```

- Each is pinned to the exact file Nomad checked. If the directory's copy changes, it isn't served until the index is rebuilt; `nomad add --openapi <url>` adds the current file for yourself.
- Big APIs are narrowed with `--only` by their parts (tags, or the first part of their paths such as `charges`).
- Keys go the way the file says: an API key, `user:password` for HTTP Basic, or an access token you already have from the API's own sign-in.
- Keys are read on every call, so `nomad add <id> --key` takes effect straight away, with no restart (npm packages, which read their key when they start, are the exception).
- For OAuth APIs, `nomad add <id> --key` also takes a refresh token (and your app's client ID and secret, when the API needs them). When the access token runs out, Nomad renews it at the token address the API's file names and tries the call again once. If it can't, the agent gets a clear 401 with the API's answer and the command to set a new token.
- Pages for these say they come from the directory, not the company. A company can claim its name by listing itself from its own domain.
- Agents can find tools themselves with `find_tools` and `add_tools` on Nomad's MCP server. They give the command for you to run; they never add anything.

Nomad's team rebuilds the index with `npx tsx scripts/build-directory.ts --list list.json`.

## For projects

1. Write `nomad.json` (the format is at thenomad.website/docs/add). Check it with `npx thenomad listing check nomad.json`.
2. Serve it at `https://your-domain/.well-known/nomad.json`, with no redirect. That shows the project is yours; every address in it must be on that domain or a subdomain.
3. List your domain at thenomad.website/add. Nomad checks the file, looks for keys and secrets, runs Venin over the descriptions and skill, and confirms the npm version exists or that your hosted server answers with the tools you listed. It checks again every day.

Your page says it was listed by your domain and checked automatically. Nomad doesn't review listings by hand and never calls one official or a partner.

## Hosted agents

Creators can let their hosted agents (not Traders) use tools from up to 3 listings, under the agent's settings on the account page. Only keyless hosted servers qualify, and only tools the project declares as not moving money, named like a read, and marked read-only by the server itself. Every answer is checked by Venin and withheld if it holds planted instructions.

## For Nomad's team

`NOMAD_LISTING_BLOCK` (comma separated ids or domains) takes listings off the site and out of `nomad add`. `AGENT_LISTINGS=off` stops hosted agents using them.
