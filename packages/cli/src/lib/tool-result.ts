/**
 * The CLI form of a tool result. The daemon reads each call once into a
 * neutral result and answers it over REST (`POST /tools/<name>`,
 * `GET /tools/jobs/<id>`); this reads that answer back and decides what
 * `agentproto call` prints and its exit code:
 *
 * | Result        | Printed                                   | Exit |
 * |---------------|-------------------------------------------|------|
 * | value         | readable text, or `--json`                | 0    |
 * | page          | the items; the next `--cursor` on stderr  | 0    |
 * | job           | the job id (or the result with `--wait`)  | 0    |
 * | invalid input | `<code>: <message>`, the error with `--json` | 2 |
 * | refused, not found, conflict, failure | idem              | 1    |
 *
 * Exit codes 3 to 6 mean other things for other commands: the detail is the code.
 */

export type CliResult =
  | { readonly kind: "value"; readonly value: unknown; readonly body: Record<string, unknown> }
  | { readonly kind: "page"; readonly items: unknown[]; readonly nextCursor?: string; readonly body: Record<string, unknown> }
  | { readonly kind: "job"; readonly jobId: string; readonly location?: string; readonly body: Record<string, unknown> }
  | { readonly kind: "error"; readonly code: string; readonly message: string; readonly exit: number; readonly body: Record<string, unknown> }

/** The exit code of an error answer: 2 for invalid input, else 1. */
export const exitOf = (status: number): number => (status === 400 ? 2 : 1)

/** Read a REST answer (status, `Location`, JSON body) back into what the CLI prints. */
export function cliResultOf(status: number, body: Record<string, unknown>, location?: string | null): CliResult {
  if (status === 202 && typeof body.jobId === "string") {
    const where = location ?? (typeof body.location === "string" ? body.location : undefined)
    return { kind: "job", jobId: body.jobId, ...(where ? { location: where } : {}), body }
  }
  if (status >= 200 && status < 300) {
    if (Array.isArray(body.items) && !("result" in body)) {
      return { kind: "page", items: body.items, ...(typeof body.nextCursor === "string" ? { nextCursor: body.nextCursor } : {}), body }
    }
    return { kind: "value", value: body.result, body }
  }
  return {
    kind: "error",
    code: typeof body.error === "string" ? body.error : "error",
    message: typeof body.message === "string" ? body.message : `the daemon answered ${status}`,
    exit: exitOf(status),
    body,
  }
}

export interface CliPrinter {
  out: (text: string) => void
  err: (text: string) => void
}

const readable = (value: unknown): string => (typeof value === "string" ? value : JSON.stringify(value, null, 2))

/** Print a result for the tool `name`, the way `--json` asks; returns the exit code. */
export function printCliResult(name: string, result: CliResult, json: boolean, io: CliPrinter): number {
  if (json) {
    io.out(JSON.stringify(result.body, null, 2))
    return result.kind === "error" ? result.exit : 0
  }
  switch (result.kind) {
    case "value":
      io.out(readable(result.value))
      return 0
    case "page":
      io.out(readable(result.items))
      if (result.nextCursor !== undefined) io.err(`more: agentproto call ${name} --cursor ${result.nextCursor}`)
      return 0
    case "job":
      io.out(result.jobId)
      io.err(`still running as tool job ${result.jobId}: add --wait to wait for it, or read it with \`agentproto call tool_job_get --jobId ${result.jobId}\``)
      return 0
    case "error":
      io.err(`${result.code}: ${result.message}`)
      return result.exit
  }
}
