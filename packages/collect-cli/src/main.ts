import { type ExitCode, type Io, UsageError, err, out } from "./io"
import { runConnectors } from "./commands/connectors"
import { runDoctor } from "./commands/doctor"
import { runExport } from "./commands/export"
import { runInit } from "./commands/init"
import { runRuns, runStatus } from "./commands/inspect"
import { runReparse } from "./commands/reparse"
import { runResume, runRun } from "./commands/run"
import { classify } from "./commands/shared"
import { VERSION } from "./version"

export type { ExitCode }

export function defaultIo(): Io {
  return { stdout: process.stdout, stderr: process.stderr, env: process.env, cwd: process.cwd() }
}

const HELP = `collect: collect public posts and articles with provenance (v${VERSION})

Commands:
  init <store>                 Create a store
  connectors                   List the connectors that are registered or loaded
  doctor [recipe.yaml]         Check connectors: access level, secret (name only), transports, browser session
                               [--source id]... (default: every registered connector)
                               With a browser configured: lists its tools, opens and closes a blank tab,
                               and asks each session connector whether its site has an open session.
  run [recipe.yaml]            Run a recipe
                               [--source id]... [--query text]... [--subject label] [--max n]
                               [--dry-run] [--store path]
                               Without a recipe, --source (and --query with --subject) makes a trial run.
  resume <runId>               Continue an interrupted run (done tasks are not fetched again)
  runs                         List the runs of a store
  status <runId>               Task states and report of one run
  export                       Items as JSONL (default) or --format csv
                               [--source id] [--out file]
  reparse --into <new store>   Rebuild items, observations, actors and pickups from stored raws.
                               No network; the source store is never modified. The copy keeps the run
                               records of its raws for reparsing again; it is not meant for resume.

Browser (run, resume, doctor), over an MCP server for an already-connected browser:
  --browser-mcp url            streamable-HTTP endpoint ($COLLECT_BROWSER_MCP)
  --browser-profile name       chrome-devtools (default, stable page ids), chrome-devtools-index (older
                               servers that name pages by index; exclusive mode) or tab-tools
                               ($COLLECT_BROWSER_PROFILE)
  --browser-proxy-tool name    reach the browser tools through one tool taking { alias, toolName, args }
  --browser-alias name         alias sent to the proxy tool (both go together)
  --browser-instance name      browser instance sent with every call (tab-tools)
  --browser-pace min-max       wait between page actions in ms, e.g. 2000-6000 (default; $COLLECT_BROWSER_PACE)
  --browser-header 'Name: v'   extra header, e.g. authorisation (repeatable; $COLLECT_BROWSER_HEADER, one
                               per line). Values never appear in output.
  The browser only reads pages: no clicks, no typing, no forms.

Options on every command:
  --json         machine output on stdout (progress stays on stderr)
  --store path   store to use (default: $COLLECT_STORE or ./collect-store)
  --connector f  load connector modules from a file (repeatable; also "connectors:" in a recipe)
  -q, --quiet    no progress on stderr
  -h, --help     this help

Exit codes: 0 success, 1 partial failure, 2 usage error, 3 store locked or unreadable.
`

const COMMANDS: Record<string, (argv: string[], io: Io) => Promise<ExitCode>> = {
  init: runInit,
  connectors: runConnectors,
  doctor: runDoctor,
  run: runRun,
  resume: runResume,
  runs: runRuns,
  status: runStatus,
  export: runExport,
  reparse: runReparse,
}

/** An Io whose writes pass through every registered redactor (secrets resolved during the command). */
function guarded(io: Io): Io {
  const redactors: Array<(text: string) => string> = []
  const scrub = (text: string) => redactors.reduce((t, r) => r(t), text)
  const wrap = (s: Io["stdout"]): Io["stdout"] => ({
    write: (chunk) => s.write(redactors.length ? scrub(chunk) : chunk),
    once: s.once ? s.once.bind(s) : undefined,
  })
  return { ...io, stdout: wrap(io.stdout), stderr: wrap(io.stderr), addRedactor: (r) => void redactors.push(r) }
}

/** Run the CLI in-process. Returns the exit code; never calls `process.exit`. */
export async function main(argv: string[], io: Io = defaultIo()): Promise<ExitCode> {
  const [cmd, ...rest] = argv
  if (!cmd || cmd === "--help" || cmd === "-h" || cmd === "help") {
    out(io, HELP)
    return cmd ? 0 : 2
  }
  if (cmd === "--version" || cmd === "-v") {
    out(io, VERSION)
    return 0
  }
  const run = Object.hasOwn(COMMANDS, cmd) ? COMMANDS[cmd] : undefined
  if (!run) {
    err(io, `collect: unknown command "${cmd}". Try --help.`)
    return 2
  }
  if (rest.includes("--help") || rest.includes("-h")) {
    out(io, HELP)
    return 0
  }
  const safe = guarded(io)
  try {
    return await run(rest, safe)
  } catch (e) {
    const c = classify(e)
    if (c) {
      err(safe, `collect: ${c.message}`)
      return c.code
    }
    err(safe, `collect: ${e instanceof Error ? e.message : String(e)}`)
    return 1
  }
}

export { UsageError }
