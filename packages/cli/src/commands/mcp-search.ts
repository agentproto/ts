/**
 * `agentproto mcp search <words>` — look for an MCP server in the open library and test the best ones before showing them.
 *
 * The words go to the registry that is searched and to nothing else. The servers shown were contacted from this machine, without an
 * account, to see whether they answer: no registration, no token. Nothing is added; `mcp add --url … --read-only` does that.
 */

import {
  officialRegistry,
  searchLibrary,
  type LibraryHit,
  type LibrarySearchResult,
  type LibrarySource,
  type ProbeStatus,
} from "@agentproto/runtime/mcp-library"

const USAGE = "usage: agentproto mcp search <words…> [--json] [--limit <1-10>]"

const printable = (s: string): string => s.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff]/g, "")
const short = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s)

const STATUS_TEXT: Record<ProbeStatus, string> = {
  open: "no account needed",
  "sign-in": "needs an account (sign-in available)",
  "needs-client": "needs an account (an app must be created with its publisher first)",
  "needs-key": "key to provide (cannot be added yet)",
  unreachable: "unreachable",
}

export interface SearchArgs { query: string; json: boolean; limit: number }

export function parseSearchArgs(argv: readonly string[]): SearchArgs | { error: string } {
  const words: string[] = []
  let json = false
  let limit = 5
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    if (a === "--json") json = true
    else if (a === "--limit") {
      const n = Number(argv[++i])
      if (!Number.isInteger(n) || n < 1 || n > 10) return { error: "--limit takes a number from 1 to 10" }
      limit = n
    } else if (a.startsWith("-")) return { error: `unknown option '${a.split("=")[0]}'` }
    else words.push(a)
  }
  const query = words.join(" ").trim()
  if (query.length < 3) return { error: `at least 3 characters to search for. ${USAGE}` }
  return { query, json, limit }
}

export interface McpSearchDeps {
  sources: readonly LibrarySource[]
  print: (line: string) => void
  /** Tests point the probe at local servers. */
  probe?: Parameters<typeof searchLibrary>[2]
}

export function addCommand(entry: { url: string; transport: string }): string {
  const url = entry.url.replaceAll("'", "'\\''")
  return `agentproto mcp add <name> --url '${url}'${entry.transport === "sse" ? " --sse" : ""} --read-only`
}

export function formatHit(hit: LibraryHit, index: number): string[] {
  const { entry, probe } = hit
  const title = short(printable(entry.title || entry.name), 80)
  const who = entry.publisherConfirmed ? `published by ${printable(entry.publisher)}` : `listed by ${printable(entry.publisher)}, not confirmed`
  const url = printable(entry.url)
  const lines = [
    `${index + 1}. ${title}`,
    `   ${url}`,
    `   ${who} · ${STATUS_TEXT[probe.status]}${entry.needsHeader ? " · the listing asks for a header" : ""}`,
  ]
  if (probe.status === "open") lines.push(`   add: ${addCommand({ url, transport: entry.transport })}`)
  else if (probe.status === "sign-in" || probe.status === "needs-client") lines.push("   cannot be added read-only yet")
  const description = short(printable(entry.description).replace(/\s+/g, " ").trim(), 120)
  if (description) lines.push(`   ${description}`)
  return lines
}

/** Returns the process exit code: 1 only when every source failed. */
export async function mcpSearch(args: SearchArgs, deps: McpSearchDeps): Promise<number> {
  const result: LibrarySearchResult = await searchLibrary(args.query, deps.sources, { ...deps.probe, limit: args.limit })
  const allFailed = deps.sources.length > 0 && result.failures.length === deps.sources.length
  if (args.json) {
    deps.print(JSON.stringify({ query: args.query, hits: result.hits, failures: result.failures, hidden: result.hidden }, null, 2))
    return allFailed ? 1 : 0
  }
  for (const f of result.failures) deps.print(`The ${f.source} could not be searched: ${printable(f.error)}`)
  if (result.hits.length === 0) {
    if (!allFailed) deps.print(`Nothing that answers was found for '${args.query}'${result.hidden ? ` (${result.hidden} listed server(s) did not answer)` : ""}.`)
    return allFailed ? 1 : 0
  }
  deps.print(`Found for '${args.query}' (listed by the open registry, which is not checked; these servers were contacted to see if they answer):`)
  result.hits.forEach((h, i) => deps.print(formatHit(h, i).join("\n")))
  return 0
}

export async function runMcpSearch(argv: readonly string[]): Promise<number> {
  const args = parseSearchArgs(argv)
  if ("error" in args) {
    process.stderr.write(`agentproto mcp search: ${args.error}\n`)
    return 2
  }
  try {
    return await mcpSearch(args, { sources: [officialRegistry()], print: line => void process.stdout.write(line + "\n") })
  } catch (err) {
    process.stderr.write(`agentproto mcp search: ${err instanceof Error ? err.message : String(err)}\n`)
    return 1
  }
}
