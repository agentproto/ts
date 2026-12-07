import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import type { Judge } from "./judge.js"
import { validateCourse, type ValidationReport } from "./validate.js"

export interface Io {
  out(text: string): void
  err(text: string): void
}
export const defaultIo = (): Io => ({ out: (t) => process.stdout.write(t), err: (t) => process.stderr.write(t) })

const USAGE = `Usage: course validate <dir> [options]

  --json                       print the report as JSON
  --judge <module>             ES module whose default export (or \`judge\`) is a Judge, used for judge steps
  --require-judge              a judge case that cannot be replayed is an error
  --min-judge-cases <g,b,n>    minimum good, bad, borderline cases of a judge step (default 3,3,2)
  -h, --help                   show this help
`

export function formatReport(r: ValidationReport): string {
  const lines: string[] = []
  if (r.course) lines.push(`${r.course.title} (${r.course.id} ${r.course.version})`)
  for (const s of r.steps) {
    const count = (st: string) => s.cases.filter((c) => c.status === st).length
    const judge = s.judge ? `  judge ${s.judge.source}: ${s.judge.agreed}/${s.judge.total} agree` : ""
    lines.push(`  ${s.step}: ${count("ok")} ok, ${count("fail")} failed, ${count("skipped")} skipped${judge}`)
    for (const c of s.cases) if (c.status !== "ok") lines.push(`    ${c.status} ${c.id} (${c.kind})${c.detail ? `: ${c.detail}` : ""}`)
  }
  for (const d of r.durations) lines.push(`  variant ${d.variant}: ${d.minutes} min`)
  const errors = r.issues.filter((i) => i.severity === "error")
  const warnings = r.issues.filter((i) => i.severity === "warning")
  for (const i of [...errors, ...warnings]) lines.push(`${i.severity} [${i.code}] ${i.where}: ${i.message}`)
  lines.push(r.ok ? `ok (${warnings.length} warning(s))` : `failed: ${errors.length} error(s), ${warnings.length} warning(s)`)
  return lines.join("\n") + "\n"
}

async function loadJudge(path: string): Promise<Judge> {
  const mod = (await import(pathToFileURL(resolve(path)).href)) as { default?: unknown; judge?: unknown }
  const candidate = (mod.default ?? mod.judge) as Judge | undefined
  if (!candidate || typeof candidate.judge !== "function") throw new Error(`${path} does not export a Judge (an object with a judge() method)`)
  return candidate
}

/** Returns the process exit code: 0 valid, 1 the course has errors, 2 bad usage. */
export async function main(argv: string[], io: Io = defaultIo()): Promise<number> {
  const [command, ...rest] = argv
  if (command === undefined || command === "-h" || command === "--help") {
    io.out(USAGE)
    return command === undefined ? 2 : 0
  }
  if (command !== "validate") {
    io.err(`course: unknown command "${command}"\n${USAGE}`)
    return 2
  }
  let dir: string | undefined
  let json = false
  let requireJudge = false
  let judgePath: string | undefined
  let min: [number, number, number] | undefined
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!
    if (a === "--json") json = true
    else if (a === "--require-judge") requireJudge = true
    else if (a === "--judge") judgePath = rest[++i]
    else if (a === "--min-judge-cases") {
      const parts = (rest[++i] ?? "").split(",").map(Number)
      if (parts.length !== 3 || parts.some((n) => !Number.isInteger(n) || n < 0)) {
        io.err("course: --min-judge-cases takes three integers, e.g. 3,3,2\n")
        return 2
      }
      min = parts as [number, number, number]
    } else if (a === "-h" || a === "--help") {
      io.out(USAGE)
      return 0
    } else if (a.startsWith("-")) {
      io.err(`course: unknown option "${a}"\n${USAGE}`)
      return 2
    } else if (dir === undefined) dir = a
    else {
      io.err("course: validate takes one folder\n")
      return 2
    }
  }
  if (dir === undefined || (rest.includes("--judge") && judgePath === undefined)) {
    io.err(USAGE)
    return 2
  }
  let judge: Judge | undefined
  if (judgePath !== undefined) {
    try {
      judge = await loadJudge(judgePath)
    } catch (e) {
      io.err(`course: ${(e as Error).message}\n`)
      return 2
    }
  }
  const report = await validateCourse(dir, { ...(judge ? { judge } : {}), requireJudge, ...(min ? { minJudgeCases: min } : {}) })
  io.out(json ? JSON.stringify(report, null, 2) + "\n" : formatReport(report))
  return report.ok ? 0 : 1
}
