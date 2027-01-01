export const metadata = { title: "List your tools", description: "How a project lists its agent tools on Nomad with one nomad.json, so one line sets them up in every agent app." };

const EXAMPLE = `{
  "nomad": 1,
  "id": "acme",
  "name": "Acme",
  "description": "Quotes and swaps on Robinhood Chain.",
  "website": "https://acme.xyz",
  "docs": "https://acme.xyz/docs",
  "server": { "url": "https://mcp.acme.xyz/mcp" },
  "key": { "env": "ACME_API_KEY", "header": "Authorization", "prefix": "Bearer ", "where": "https://acme.xyz/keys" },
  "skill": "https://acme.xyz/SKILL.md",
  "tools": [
    { "name": "get_price", "does": "A token's price." },
    { "name": "quote_route", "does": "The best route for a swap, without sending it." },
    { "name": "swap", "does": "Swaps tokens.", "money": true }
  ]
}`;

export default function AddDocs() {
  return (
    <>
      <p className="label">Documentation</p>
      <h1>List your tools</h1>
      <p>
        Describe your agent tools once, in a <code>nomad.json</code> served from your own domain, and Nomad sets them up in every agent app it knows: Claude Code, Codex, Cursor, Gemini CLI, OpenClaw, Hermes and the Claude desktop app. People add them with one line, <code>npx thenomad add &lt;id&gt;</code>, and your page on Nomad keeps the setup current for every app.
      </p>

      <h2 id="public">Public APIs, by name</h2>
      <p>
        More than 2,000 public APIs from the APIs.guru OpenAPI Directory can be added by name, with no listing needed: <code>npx thenomad add stripe --only charges</code>. Find them by what they do with <code>npx thenomad search weather</code> or on <a href="https://www.thenomad.website/add#apis">thenomad.website/add</a>. Nomad read every one with its own OpenAPI reader (Swagger 2.0 files are converted) and pinned each to the exact file it checked, so a file that has changed since isn&apos;t served until it is checked again. Big APIs are narrowed with <code>--only</code> by their parts. APIs that need a key take it the way their file says: an API key, a user name and password, or an access token you already have from the API&apos;s own sign-in. Keys are read on every call, so a new one works with no restart. For OAuth APIs you can also give a refresh token: when the access token runs out, Nomad renews it and tries the call again once, and if it can&apos;t, the agent gets a clear 401 with the command to set a new token. These pages say they come from the directory, not from the company, and a company can claim its page by listing itself under the same name from its own domain. API definitions supplied by <a href="https://APIs.guru">APIs.guru</a>.
      </p>
      <p>
        Agents can find tools themselves: Nomad&apos;s MCP server (<code>nomad connect</code>) has <code>find_tools</code>, which searches by what a tool should do, and <code>add_tools</code>, which checks one and gives the command for you to run. An agent never adds anything itself. Hosted agents can use keyless public APIs with at most 60 operations, from their settings on the account page.
      </p>

      <h2>1. Write nomad.json</h2>
      <pre>{EXAMPLE}</pre>
      <ul>
        <li>
          <strong>id</strong>: 2 to 32 lowercase letters, digits or dashes. It is yours for as long as your domain serves the file. Integrations built into Nomad keep their own ids.
        </li>
        <li>
          <strong>server</strong>: <code>{`{"url": "https://..."}`}</code> for a hosted MCP server (Streamable HTTP), <code>{`{"package": "@acme/mcp", "version": "1.2.0", "args": []}`}</code> for an npm package people run on their computer (the version is exact, so everyone runs the version Nomad checked), or <code>{`{"openapi": "https://acme.xyz/openapi.json"}`}</code> for an API with an OpenAPI 3 file and no MCP server at all.
        </li>
        <li>
          <strong>key</strong> (if you need one): the variable your server reads it from, or for a hosted server the header and prefix it goes in, and where people get one. Never the key itself. Nomad asks for the key once, keeps it on the person&apos;s computer, and passes it to your server when an app starts it.
        </li>
        <li>
          <strong>env</strong> (npm only): plain settings your server needs. Settings that change how programs start (PATH, NODE_OPTIONS and the like) are refused.
        </li>
        <li>
          <strong>skill</strong> (optional): a SKILL.md that apps with skills load next to your tools.
        </li>
        <li>
          <strong>tools</strong>: each tool as your server lists it, what it does in a sentence, and <code>&quot;money&quot;: true</code> for anything that moves money. Tools named like swaps, orders, payments, bets or transfers are checked as money tools whatever the file says.
        </li>
      </ul>
      <h2 id="openapi">No MCP server? Use your API</h2>
      <p>
        With <code>{`"server": {"openapi": "..."}`}</code>, Nomad turns each operation in your OpenAPI file into a tool, named from its operationId, described by its summary, taking its parameters and JSON body. Nomad&apos;s command line serves them on the person&apos;s computer, through Nomad Guard, from the copy of your file Nomad checked, and the key goes from their computer straight to your API, where your securitySchemes say (an API key header or query parameter, or a bearer token). List the operations to offer in <code>tools</code>, at most 60; see what your file gives with <code>npx thenomad openapi tools https://acme.xyz/openapi.json</code>. GET operations count as reads; every other operation is checked against the person&apos;s limits. For an OpenAPI listing, <code>key</code> takes only <code>where</code> and <code>optional</code>. Your API&apos;s server address must be on your domain too.
      </p>
      <p>
        Anyone can also add any API for their own use, listed or not: <code>npx thenomad add --openapi https://api.example.com/openapi.json</code>. Their copy is never sent to Nomad.
      </p>

      <p>Every address in the file must be https on your domain or one of its subdomains. Check it before you publish it:</p>
      <pre>npx thenomad listing check nomad.json</pre>

      <h2>2. Serve it</h2>
      <p>
        Put it at <code>https://your-domain/.well-known/nomad.json</code>, with no redirect. Serving it there is what shows the project is yours.
      </p>

      <h2>3. List it</h2>
      <p>
        Give your domain at <a href="https://www.thenomad.website/add#list">thenomad.website/add</a>. Nomad checks the file against these rules, looks for keys and secrets, runs Venin over every description and the skill, and confirms your npm package exists at that version or that your server answers with the tools you listed. A listing that passes gets its page right away, and is checked again every day. One that stops passing can&apos;t be added until it passes again. Change the file and list it again to update your page.
      </p>

      <h2>What people get</h2>
      <ul>
        <li>One line sets your tools up in every agent app on their computer, with a backup of every file it changes. <code>npx thenomad add --update</code> brings them up to your latest checked listing, and <code>npx thenomad remove &lt;id&gt;</code> takes them out.</li>
        <li>
          Your server starts through <a href="/docs#guard">Nomad Guard</a>: reads go straight through, and money tools are checked against the person&apos;s limits first.
        </li>
        <li>For keyless hosted servers, creators can let Nomad&apos;s hosted agents use your read-only tools: the ones you declare as not moving money that your server also marks read-only.</li>
        <li>Your page says it was listed by your domain and checked automatically. Nomad doesn&apos;t review listings by hand, and never calls a listing official or a partner.</li>
      </ul>
      <p>
        A badge for your docs: <code>[![Add with Nomad](https://www.thenomad.website/api/listings/&lt;id&gt;/badge)](https://www.thenomad.website/add/&lt;id&gt;)</code>
      </p>
    </>
  );
}
