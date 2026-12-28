import Link from "next/link";
import { InstallNomad } from "@/components/InstallNomad";

export const metadata = { title: "Getting started", description: "Install Nomad with one line, find your agents and run your first previewed move." };

export default function Docs() {
  return (
    <>
      <p className="label">Documentation</p>
      <h1>Getting started</h1>
      <p>
        Nomad runs on your own computer and reads agents from the folders their platforms already use, such as <code>~/.openclaw</code>, <code>~/.claude</code>, <code>~/.codex</code> and <code>~/.hermes</code>.
      </p>

      <h2>Install in one line</h2>
      <p>No Node.js, no admin rights and nothing else to set up first. Pick your system, paste the line, and Nomad installs like any other app.</p>
      <InstallNomad />
      <p>
        The installer checks the download against its published fingerprint, adds the <code>nomad</code> command and a Nomad app to your Start menu, Applications or apps menu, and leaves your agents untouched. Remove it any time with <code>nomad uninstall</code>. Nomad keeps its library, backups and receipts in <code>~/.nomad</code>; set <code>NOMAD_HOME</code> to use another folder.
      </p>

      <h2>Open Nomad</h2>
      <p>
        Open Nomad from your apps, or type <code>nomad ui</code>. The dashboard runs in your browser from <code>127.0.0.1</code> with a one-time session token, so only your computer can reach it. Everything the command line does is there too, including the move wizard.
      </p>

      <h2>Reach your agents from any app</h2>
      <p>
        Run <code>nomad connect</code> once, and every app on this computer can reach <Link href="/docs/your-nomad">Your Nomad</Link>: ask &ldquo;Nomad, show my agents&rdquo; in Claude Code, Codex, OpenClaw and others, then borrow one for this chat or bring it in for good.
      </p>

      <h2>For developers</h2>
      <p>
        With Node.js 22 or newer you can skip the installer: <code>npx thenomad</code> runs it once, and <code>npm install -g thenomad</code> keeps the <code>nomad</code> command.
      </p>

      <h2>Your first move</h2>
      <p>
        Run <code>nomad</code> with nothing after it. It finds the agents on this computer, asks which one and where it should go, shows a short summary of what will move and asks once. That is the whole flow.
      </p>
      <p>The same thing in one line:</p>
      <pre className="code">
        {`nomad move openclaw claude-code      move, with a summary and one question
nomad move openclaw ./kestrel.nomad  save to a file you can share or keep
nomad move ./kestrel.nomad codex     open that file somewhere else
nomad restore <backup-id>            undo (the command is printed after every move)`}
      </pre>
      <p>
        Add <code>--dry-run</code> to only see the summary, <code>--details</code> for every file and diff, and <code>--yes</code> in scripts. A backup is always taken before anything is written.
      </p>

      <h2 id="guard">Nomad Guard</h2>
      <p>
        <code>nomad guard</code> puts Nomad&apos;s spending limits in front of an agent&apos;s money tools in Claude Code, Codex, Cursor, Gemini CLI, OpenClaw, Hermes and the Claude desktop app. It finds the MCP servers that can move money (the ones Nomad knows, and any whose name says wallet, trade, swap or pay) and starts each through a local guard, with the same settings and keys, which never leave your computer. Every money call is checked first: the most one action may spend, the most a day and money actions a day (defaults $25, $100 and 20). Reads pass; transfers, withdrawals and anything that reveals a key are refused unless you allow that tool; a call whose size Nomad can&apos;t read in dollars is refused unless you allow it, counted. A refusal reaches the agent as a tool error with the reason.
      </p>
      <p>
        <code>nomad guard status</code> shows what is guarded and what it did today, <code>nomad guard allow</code> lets one tool through, <code>nomad guard off</code> puts every server back as it was, and <code>nomad guard live --name</code> shows its decisions on Nomad Live. It can&apos;t see money moved by scripts with a raw key, or through a hosted server the app signs in to itself. The details are in the <a href="https://github.com/kadiri-seer/nomad/blob/main/docs/guides/guard.md">guard guide</a>.
      </p>

      <h2 id="deploy">Run your agent in the cloud</h2>
      <p>
        <code>nomad deploy claude-code</code> (or codex, openclaw, hermes and the rest) turns an agent you have on your computer into one that runs on Nomad around the clock, with its own wallet and limits. Nomad reads its instructions, skills and tools, takes keys out before anything leaves your computer, and shows what moves: tools agents on Nomad can use in the cloud, services you connect on your account page instead (Robinhood, Coinbase, Binance, Public, Interactive Brokers, Liquid and more), and local tools that stay behind. You finish on your account page: check its type, instructions and limits, then create it with your wallet. When Nomad Guard is set up on your computer, its limits are the starting point, within what agents on Nomad allow (50 USDG a trade, 10 trades a day). <code>--every 3</code> sets how often it runs.
      </p>
      <p>
        On the same page you can link the terminal that deployed it. A linked terminal keeps a secret on your computer (Nomad keeps only its hash) and can follow and steer the agent: <code>nomad logs</code> shows its recent runs, <code>nomad deploy claude-code --update</code> sends it your agent&apos;s current instructions, and <code>nomad handoff --to cloud</code> gives it the task from your newest Claude Code or Codex session for its next run. A terminal can never change limits, accounts or money, every change it makes is in the agent&apos;s moves, and you can unlink it on your account page. The agent runs on the AI Nomad&apos;s agents use (or your Raeto account), not your local model, and doesn&apos;t get your files. The details are in the <a href="https://github.com/kadiri-seer/nomad/blob/main/docs/guides/deploy.md">deploy guide</a>.
      </p>

      <h2 id="handoff">Hand off a task mid-way</h2>
      <p>
        When a coding agent hits its usage limit halfway through a job, <code>nomad handoff --to codex</code> in the project folder hands the task to the other agent. Nomad reads the agent&apos;s latest session for that folder from its own local log, with nothing sent anywhere, and writes <code>HANDOFF.md</code>: the goal, what is done and left, the next step, what you said along the way, what was tried and failed, the files changed and where it stopped. Secrets are redacted. A short note at the top of the other agent&apos;s instructions file (<code>AGENTS.md</code> or <code>CLAUDE.md</code>) tells it to read the handoff first, and the setup moves too: instructions, skills, memory and tools, with the usual summary and backup. Open the other agent in the same folder and tell it to continue; hand it back with <code>nomad handoff --to claude-code</code>.
      </p>
      <p>
        It works between Claude Code and Codex, both ways. <code>--dry-run</code> shows the handoff without writing it, <code>--no-setup</code> hands over only the task, and <code>--session</code> reads a particular log. The handoff is read straight from the log, without an AI, so it is as good as the to-do list and the messages in the session.
      </p>

      <h2>Signed packages</h2>
      <p>
        <code>nomad move openclaw ./kestrel.nomad --sign</code> signs the file with a key Nomad creates for you. Anyone opening it sees who signed it: you, someone they trust, or an unknown key. If a single byte changed after signing, Nomad reports a broken signature. <code>nomad keys</code> shows your fingerprint, and <code>nomad trust kestrel.nomad --name Ada</code> trusts the key that signed a file you received.
      </p>

      <h2>Sources and destinations</h2>
      <p>Wherever a command takes a source you can pass:</p>
      <ul>
        <li>
          a platform at its default location: <code>openclaw</code>, <code>hermes</code>
        </li>
        <li>
          a platform folder and agent: <code>claude-code:~/work/app#subagent:reviewer</code>, <code>hermes:~/.hermes#profile:research</code>
        </li>
        <li>
          a package: <code>./kestrel.nomad</code> (older <code>.agentpack</code> and <code>.jetpack</code> files work too)
        </li>
        <li>
          an agent in your library by name or id, optionally a version: <code>Kestrel@3</code>
        </li>
      </ul>
      <p>
        Destinations for <code>nomad move</code> are a platform (<code>codex</code>), a platform with a folder (<code>claude-code:~/work/app</code>) or a file ending in <code>.nomad</code>. Platforms without a default location, such as Cursor, use the current folder.
      </p>

      <h2>Conflict modes</h2>
      <ul>
        <li>
          <strong>merge</strong> (default) keeps everything already at the destination and adds what is missing. Differences are reported, never overwritten.
        </li>
        <li>
          <strong>copy</strong> creates a separate agent: a new OpenClaw agent, a Claude Code subagent, a Hermes profile.
        </li>
        <li>
          <strong>replace</strong> overwrites the agent&apos;s configuration. Content Nomad did not write, or that you edited afterwards, needs an explicit approval flag.
        </li>
      </ul>

      <h2>Command reference</h2>
      <pre className="code">
        {`nomad scan                      find platforms and agents
nomad adapters [--platform id]  capabilities per platform
nomad list                      agents in your library
nomad inspect <source>          what an agent contains
nomad                           guided move
nomad move <from> <to>          move to a platform or a .nomad file
nomad export <source> [--sign]  write a .nomad file
nomad import <pack> [--to id]   import, optionally into a platform
nomad migrate --from --to       the long form of move, every option
nomad keys | trust | untrust    signing keys
nomad validate <pack>           check a package
nomad versions <agent>          version history
nomad compare <agent> 1 3       compare versions
nomad compare --left --right    compare two locations
nomad backup <agent>            snapshot an agent's files
nomad backups | restore <id>    list and restore backups
nomad duplicate <agent>         copy under a new identity
nomad sync <agent>              push primary to other locations
nomad history | receipt <op>    past operations
nomad mcp [--allow-writes]      MCP server for assistants
nomad ui                        local web app`}
      </pre>
      <p>
        Global flags: <code>--json</code>, <code>--quiet</code>, <code>--verbose</code>, <code>--home</code>. Exit codes: 0 success, 1 error, 2 usage, 3 approval needed, 4 invalid package, 5 verification failed, 6 rolled back.
      </p>

      <h2>Use it from an assistant</h2>
      <p>
        <code>nomad mcp</code> exposes listing, inspection, compatibility checks, previews and exports to any MCP client. It is read only unless started with <code>--allow-writes</code>, and even then an assistant can only apply a preview by quoting its token. Replace mode, edited files, broader permissions and commands from packages also need <code>--allow-replace</code>.
      </p>
      <p>
        Plugins for Claude Code, OpenClaw and Hermes live in the <code>plugins/</code> folder of the repository. Continue with <Link href="/docs/format">the agent format</Link> or <Link href="/docs/adapters">the platform matrix</Link>.
      </p>
    </>
  );
}
