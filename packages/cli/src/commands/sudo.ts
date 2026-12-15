import { parseArgs } from "node:util"
import { describeDaemonError, discoverDaemon, httpPostJson, printNoDaemonError } from "./_daemon-helpers.js"

const USAGE = `Usage:
  agentproto sudo request --target <local|machine> winget <install|upgrade> --id <package> --version <version> [--source winget]
  agentproto sudo status <request-id> [--target <local|machine>]
  agentproto sudo authority --directory <private-directory>
`

export async function runSudo(args: readonly string[]): Promise<number> {
  const [action, ...rest] = args
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(USAGE)
    return 0
  }

  try {
    if (action === "authority") {
      const { values } = parseArgs({ args: rest, options: { directory: { type: "string" } } })
      if (!values.directory) throw new Error(USAGE)
      const { serveSudoAuthority } = await import("@agentproto/runtime")
      const shutdown = new AbortController()
      const stop = () => shutdown.abort()
      process.once("SIGINT", stop)
      process.once("SIGTERM", stop)
      try {
        await serveSudoAuthority(values.directory, shutdown.signal)
      } finally {
        process.removeListener("SIGINT", stop)
        process.removeListener("SIGTERM", stop)
      }
      return 0
    }

    let payload: object
    if (action === "request") {
      const { values, positionals } = parseArgs({
        args: rest, allowPositionals: true,
        options: {
          target: { type: "string" },
          id: { type: "string" },
          version: { type: "string" },
          source: { type: "string", default: "winget" },
        },
      })
      const [manager, operation] = positionals
      if (positionals.length !== 2 || manager !== "winget" || (operation !== "install" && operation !== "upgrade") ||
          !values.target || !values.id || !values.version || values.source !== "winget") {
        throw new Error(USAGE)
      }
      payload = { target: values.target, operation, id: values.id, version: values.version, source: values.source }
    } else if (action === "status") {
      const { values, positionals } = parseArgs({
        args: rest, allowPositionals: true, options: { target: { type: "string", default: "local" } },
      })
      if (positionals.length !== 1) throw new Error(USAGE)
      payload = { target: values.target, id: positionals[0] }
    } else {
      throw new Error(USAGE)
    }

    const report = await discoverDaemon()
    if (!report.found) {
      printNoDaemonError(report, "agentproto sudo")
      return 2
    }
    const result = await httpPostJson<{ ok: boolean; error?: string }>(
      `${report.found.url}/sudo/v1/${action}`, payload, report.found.token,
      { signal: AbortSignal.timeout(30_000) },
    )
    if (!result.ok) {
      process.stderr.write(`agentproto sudo: ${result.error ?? "request refused"}\n`)
      return 1
    }
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    return 0
  } catch (error) {
    process.stderr.write(`agentproto sudo: ${describeDaemonError(error instanceof Error ? error.message : String(error))}\n`)
    return 2
  }
}
