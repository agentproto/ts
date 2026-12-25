/**
 * `agentproto app init <template> [dir]`
 * `agentproto app validate [dir] [--json]`
 *
 * INIT wraps `create-agentproto-app`'s `scaffoldApp` (the same op `pnpm
 * create agentproto-app` drives) so an app can be bootstrapped without a
 * second package install. The `trame` template emits the minimal AIP app
 * trame — one agent, one workflow (a harness-pinned agent step with a
 * `promptFile`, then one `kind: gate` step), a single-file UI stage board,
 * `gates/example.mjs`, `scripts/verify.mjs`, `data/DATA.md`, and a
 * `node:test` suite — everything `app validate` knows how to check.
 *
 * VALIDATE is the read-side counterpart: load the app with
 * `@agentproto/app`'s `loadAppHandle` (which itself loads every
 * AGENT.md and re-runs `defineApp`), load every declared WORKFLOW.md with
 * `@agentproto/workflow-loader` (harness/promptFile/gate blocks validated
 * by the loader), check each `ui.tools` entry against the known daemon
 * tool surface (below), require `data/DATA.md` when a `data.dir` is
 * declared, and finally run the APP.md `verify.command` (argv split, NO
 * shell, cwd = app dir, 10-minute cap) — propagating its exit code and
 * printing its stdout. `--json` prints `{ ok, findings: [{scope, level,
 * message}] }` for machines; exit 0 iff `ok`.
 */

import { readFile } from "node:fs/promises"
import { spawn } from "node:child_process"
import { isAbsolute, join, resolve } from "node:path"
import { parseArgs } from "node:util"

import { readFrontMatter } from "@agentproto/manifest/front-matter"
import { scaffoldApp } from "create-agentproto-app/scaffold"
import {
  DEFAULT_DATA_DICTIONARY_PATH,
  dataDirEnvWarning,
  loadAppHandle,
  parseDataDictionary,
  scanDataDirEnvUsage,
} from "@agentproto/app"
import { loadWorkflowHandle } from "@agentproto/workflow-loader"
import { DAEMON_TOOL_NAMES } from "@agentproto/runtime/daemon-tool-names"

import { pathExists } from "./skill-install/shared.js"
import { expandHome } from "./skill-install/pack-resolve.js"

// ── constants ────────────────────────────────────────────────────────────

/** Cap on the verify command (10 minutes) — mirrors a workflow gate's
 *  generous-but-bounded timeout. */
const VERIFY_TIMEOUT_MS = 10 * 60 * 1000

/**
 * A `ui.tools` entry is valid when it is an `app_*` tool (accepted wholesale:
 * app tools evolve together) or a tool the daemon registers. The daemon list
 * is `DAEMON_TOOL_NAMES`, generated from a real gateway's `tools/list` and
 * kept exact by a runtime test (`daemon-tool-names.test.ts`), so it follows
 * the daemon instead of a hand-kept subset.
 *
 * Bundled AIP-14 tools shipped by the app itself (`.agentproto/tools/<id>/TOOL.md`)
 * are also valid — `collectAppFindings` accepts them by checking the loaded
 * handle's tool ids (the runtime does the same in dispatchAllowlistedAppTool G1).
 */
const DAEMON_TOOL_SET: ReadonlySet<string> = new Set(DAEMON_TOOL_NAMES)

/**
 * `imported:<alias>/<tool>` split, or undefined when malformed. Same rule as
 * the install-time check (`apps/install/ui-tool-check.ts`, not exported from
 * the runtime package, so mirrored here).
 */
function parseImportedUiTool(name: string): { alias: string; tool: string } | undefined {
  const prefix = "imported:"
  if (!name.startsWith(prefix)) return undefined
  const rest = name.slice(prefix.length)
  const slash = rest.indexOf("/")
  return slash <= 0 || slash === rest.length - 1
    ? undefined
    : { alias: rest.slice(0, slash), tool: rest.slice(slash + 1) }
}

function isKnownUiTool(name: string): boolean {
  return name.startsWith("app_") || DAEMON_TOOL_SET.has(name)
}

/**
 * Runtime node kinds an ENTRY-based workflow (`entry: ./entry.mjs`, the legacy
 * shape AIP-15 § Compatibility says hosts SHOULD keep accepting) may carry.
 * Its graph is code (`defineWorkflow`), compiled straight to
 * `@agentproto/workflow-runtime` nodes, and the loader's `reconcileEntry`
 * REQUIRES the manifest to mirror that graph kind for kind, so a pure
 * computation step is `transform` on both sides. A manifest-only workflow
 * may not use them (AIP-15: runtime-internal node types are not
 * authorable).
 */
const ENTRY_GRAPH_STEP_KINDS: readonly string[] = ["transform", "pipeline", "group"]

const KNOWN_STEP_KINDS: readonly string[] = [
  "agent",
  "gate",
  "tool",
  "branch",
  "parallel",
  "suspend",
  "approval",
  "map",
  "loop",
  "subworkflow",
]

/**
 * The workflow-loader's frontmatter schema accepts `steps: z.array(z.any())`
 * (the AIP-15 JSON Schema doesn't close the step union either), so an
 * unknown `kind` sails through `loadWorkflowHandle`. Validate checks the
 * kinds itself, walking nested step lists (map/loop bodies, parallel
 * branches). Returns the first unknown kind with its step path.
 */
function findUnknownStepKind(
  steps: readonly unknown[],
  path: string,
  known: readonly string[] = KNOWN_STEP_KINDS,
): { kind: string; path: string } | undefined {
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i]
    const at = `${path}[${i}]`
    const kind =
      typeof step === "object" &&
      step !== null &&
      "kind" in step &&
      typeof step.kind === "string"
        ? step.kind
        : undefined
    if (kind === undefined || !known.includes(kind)) {
      return { kind: kind ?? "(missing)", path: at }
    }
    if (typeof step !== "object" || step === null) continue
    if ("steps" in step && Array.isArray(step.steps)) {
      const nested = findUnknownStepKind(step.steps, `${at}.steps`, known)
      if (nested !== undefined) return nested
    }
    if ("branches" in step && Array.isArray(step.branches)) {
      for (let b = 0; b < step.branches.length; b++) {
        const branch = step.branches[b]
        if (
          typeof branch === "object" &&
          branch !== null &&
          "steps" in branch &&
          Array.isArray(branch.steps)
        ) {
          const nested = findUnknownStepKind(
            branch.steps,
            `${at}.branches[${b}].steps`,
            known,
          )
          if (nested !== undefined) return nested
        }
      }
    }
  }
  return undefined
}

const USAGE = `agentproto app init / validate — scaffold an app from a template, then check it

Usage:
  agentproto app init <template> [dir]
  agentproto app validate [dir] [--json]

init:
  Scaffold <dir> (default: the current directory) from <template> —
  react-ts | vanilla | book | trame. Refuses a non-empty target.
  'trame' emits the minimal AIP app trame: one agent, one workflow
  (agent step + gate), a single-file UI, an example gate, the verify
  umbrella, the data-plane dictionary, and a node:test suite.

validate:
  Check [dir] (default: the current directory) against the app loader:
  APP.md loads, every declared workflow loads, every ui.tools entry is a
  known daemon tool (or app_*), data/DATA.md exists when data.dir is
  declared, and the APP.md verify.command (if any) exits 0 — its stdout is
  printed and its exit code propagated. --json prints
  {ok, findings: [{scope, level, message}]}. Exit 0 iff ok.`

// ── frontmatter narrowing (tolerant — unknown keys never fail) ──────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined
}

interface AppFrontmatterDigest {
  readonly workflows: ReadonlyArray<{ readonly id: string; readonly path: string }>
  readonly uiTools: readonly string[] | undefined
  readonly dataDir: string | undefined
  readonly dataConfig: { readonly example: string; readonly file: string } | undefined
  /** True when the app declares a `data` block at all. */
  readonly dataDeclared: boolean
  /** The DATA.md path the block points at (default `.agentproto/DATA.md`). */
  readonly dataDictionary: string | undefined
  readonly verifyCommand: string | undefined
}

/**
 * Digest the APP.md frontmatter for validate's own checks. Returns
 * `undefined` when APP.md is missing/unparseable — `loadAppHandle` has
 * already produced the authoritative error finding for that case.
 */
async function readFrontmatter(
  appDir: string,
): Promise<AppFrontmatterDigest | undefined> {
  const appMdPath = join(appDir, ".agentproto", "APP.md")
  let raw: string
  try {
    raw = await readFile(appMdPath, "utf8")
  } catch {
    return undefined
  }
  let data: unknown
  try {
    data = readFrontMatter(raw).data
  } catch {
    return undefined
  }
  if (!isRecord(data)) return undefined

  const workflows: { id: string; path: string }[] = []
  if (Array.isArray(data.workflows)) {
    for (const entry of data.workflows) {
      if (!isRecord(entry)) continue
      const id = asString(entry.id)
      const path = asString(entry.path)
      if (id !== undefined && path !== undefined) workflows.push({ id, path })
    }
  }

  let uiTools: string[] | undefined
  const ui = data.ui
  if (isRecord(ui) && Array.isArray(ui.tools)) {
    uiTools = ui.tools.filter((t): t is string => typeof t === "string")
  }

  let dataDir: string | undefined
  let dataConfig: { readonly example: string; readonly file: string } | undefined
  const declaredData = data.data
  const dataDeclared = declaredData !== undefined
  const dataDictionary = dataDeclared
    ? isRecord(declaredData) &&
      typeof declaredData.dictionary === "string" &&
      declaredData.dictionary.trim() !== ""
      ? declaredData.dictionary
      : DEFAULT_DATA_DICTIONARY_PATH
    : undefined
  if (isRecord(declaredData)) {
    dataDir = asString(declaredData.dir)
    const rawConfig = declaredData.config
    if (isRecord(rawConfig)) {
      const example = asString(rawConfig.example)
      const file = asString(rawConfig.file)
      if (example !== undefined && file !== undefined) dataConfig = { example, file }
    }
  }

  let verifyCommand: string | undefined
  const verify = data.verify
  if (isRecord(verify)) verifyCommand = asString(verify.command)

  return { workflows, uiTools, dataDir, dataConfig, dataDeclared, dataDictionary, verifyCommand }
}

/**
 * Whether `relPath` is ignored by git in `cwd`. A missing git, a non-repo,
 * or any git failure counts as NOT ignored: fail closed, a real config
 * sitting in the app's code dir is refused unless git demonstrably ignores it.
 */
function isGitIgnored(cwd: string, relPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn("git", ["check-ignore", "-q", "--", relPath], {
      cwd,
      stdio: "ignore",
    })
    child.on("error", () => resolve(false))
    child.on("close", (code) => resolve(code === 0))
  })
}

// ── app init ─────────────────────────────────────────────────────────────

/** Dispatcher for `agentproto app init <template> [dir]`. */
export async function runAppInit(args: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    strict: false,
    options: {
      help: { type: "boolean", short: "h" },
    },
  })

  if (values.help) {
    process.stdout.write(`${USAGE}\n`)
    return 0
  }

  const template = positionals[0]
  if (!template) {
    process.stderr.write(
      `agentproto app init: <template> is required (react-ts | vanilla | book | trame).\n${USAGE}\n`,
    )
    return 2
  }
  const dirArg = positionals[1] ?? "."

  const outcome = await scaffoldApp({
    targetDir: resolve(process.cwd(), expandHome(dirArg)),
    template,
  })

  if (!outcome.ok) {
    process.stderr.write(`agentproto app init: ${outcome.message}\n`)
    return 2
  }

  const r = outcome.result
  process.stdout.write(
    `agentproto: scaffolded '${r.id}' (${r.template}) -> ${r.appDir}\n` +
      `  ${r.fileCount} file(s)\n` +
      `Next: agentproto app validate ${dirArg}\n`,
  )
  return 0
}

// ── app validate ─────────────────────────────────────────────────────────

interface Finding {
  readonly scope: string
  readonly level: "error" | "warning"
  readonly message: string
}

/** Dispatcher for `agentproto app validate [dir] [--json]`. */
/**
 * A manifest mixes the two forms when it carries a deprecated legacy field
 * (`entry`, `runtime`, `requires`) next to a field that only exists in the
 * superseded manifest-level shape (`code`, `run`, `runner`, `secrets`,
 * `network`). Returns the error text, or undefined when the manifest does not
 * mix them.
 */
const LEGACY_MANIFEST_FIELDS: readonly string[] = ["entry", "runtime", "requires"]
const REMOVED_MANIFEST_FIELDS: readonly string[] = ["code", "run", "runner", "secrets", "network"]

function findMixedManifestForms(data: Record<string, unknown>): string | undefined {
  const legacy = LEGACY_MANIFEST_FIELDS.filter((k) => data[k] !== undefined)
  const removed = REMOVED_MANIFEST_FIELDS.filter((k) => data[k] !== undefined)
  if (legacy.length === 0 || removed.length === 0) return undefined
  return (
    `manifest mixes the legacy form (${legacy.join(", ")}) with manifest-level ` +
    `${removed.join(", ")}. A WORKFLOW.md is orchestration only: drop ${removed.join(", ")} ` +
    `and declare them in the DRIVER of the tool step that needs them; then move ` +
    `${legacy.join(", ")} to the DRIVER as well, or remove them.`
  )
}

/** The checks behind `app validate`, minus output/exit codes: load the app,
 *  validate workflows, ui.tools, data dir, and run the verify umbrella.
 *  Reused by `catalog verify` ("does the unpacked app pass app validate?"). */
export async function collectAppFindings(appDir: string): Promise<{
  ok: boolean
  findings: Finding[]
  verifyExit: number | null
  appLoaded: boolean
}> {
  const findings: Finding[] = []

  // 1. The app loader is authoritative for APP.md + agents + workflows +
  //    the defineApp attachment invariant.
  let appLoaded = false
  let bundledToolIds: ReadonlySet<string> = new Set()
  try {
    const handle = await loadAppHandle(appDir)
    appLoaded = true
    bundledToolIds = new Set(handle.tools.map((tool) => tool.id))
  } catch (err) {
    findings.push({
      scope: "app",
      level: "error",
      message: err instanceof Error ? err.message : String(err),
    })
  }

  const fm = await readFrontmatter(appDir)

  // 2. Every declared workflow must load (the loader validates harness
  //    blocks, promptFile resolution, and gate steps).
  let verifyCommand: string | undefined
  if (fm !== undefined) {
    for (const ref of fm.workflows) {
      const wfPath = isAbsolute(ref.path) ? ref.path : join(appDir, ref.path)
      try {
        const rawFrontmatter = readFrontMatter(await readFile(wfPath, "utf8")).data
        const mixed = findMixedManifestForms(rawFrontmatter)
        if (mixed !== undefined) {
          findings.push({
            scope: `workflow:${ref.id}`,
            level: "error",
            message: `${wfPath}: ${mixed}`,
          })
          continue
        }
        const handle = await loadWorkflowHandle(wfPath, {
          onWarning: (message) =>
            findings.push({
              scope: `workflow:${ref.id}`,
              level: "warning",
              message: `${wfPath}: ${message}`,
            }),
        })
        const entryBased = typeof rawFrontmatter.entry === "string"
        const badKind = findUnknownStepKind(
          handle.steps,
          "steps",
          entryBased ? [...KNOWN_STEP_KINDS, ...ENTRY_GRAPH_STEP_KINDS] : KNOWN_STEP_KINDS,
        )
        if (badKind !== undefined) {
          findings.push({
            scope: `workflow:${ref.id}`,
            level: "error",
            message:
              `${wfPath}: unknown step kind '${badKind.kind}' at ${badKind.path} ` +
              `(known: ${KNOWN_STEP_KINDS.join(", ")}).`,
          })
        }
      } catch (err) {
        findings.push({
          scope: `workflow:${ref.id}`,
          level: "error",
          message: err instanceof Error ? err.message : String(err),
        })
      }
    }

    // 3. ui.tools entries must be known daemon tools, app_* tools,
    //    `imported:<alias>/<tool>` (the import itself is checked at install), or an
    //    AIP-14 bundled tool the app itself ships (.agentproto/tools/<id>/TOOL.md).
    //    The runtime accepts the same surface (see dispatchAllowlistedAppTool G1).
    if (fm.uiTools !== undefined) {
      for (const tool of fm.uiTools) {
        if (tool.startsWith("imported:") && parseImportedUiTool(tool) === undefined) {
          findings.push({
            scope: "ui.tools",
            level: "error",
            message:
              `malformed imported tool '${tool}': expected 'imported:<alias>/<tool>' ` +
              `with a non-empty alias and tool name.`,
          })
        } else if (
          !isKnownUiTool(tool) &&
          !bundledToolIds.has(tool) &&
          parseImportedUiTool(tool) === undefined
        ) {
          findings.push({
            scope: "ui.tools",
            level: "error",
            message:
              `unknown tool '${tool}': ui.tools entries must be app_* tools, ` +
              `imported:<alias>/<tool>, a bundled app tool id (.agentproto/tools/<id>/TOOL.md), or a tool ` +
              `the agentproto daemon registers (${DAEMON_TOOL_NAMES.length} known ` +
              `to this CLI version; a newer daemon tool needs a newer CLI).`,
          })
        }
      }
    }

    // 4. A declared `data` block must carry its readable DATA.md dictionary
    //    — the same rule a NEW install applies. The dictionary path is
    //    `data.dictionary`, defaulting to `.agentproto/DATA.md`.
    if (fm.dataDeclared && fm.dataDictionary !== undefined) {
      const dataMd = isAbsolute(fm.dataDictionary)
        ? fm.dataDictionary
        : join(appDir, fm.dataDictionary)
      if (!(await pathExists(dataMd))) {
        findings.push({
          scope: "data",
          level: "error",
          message: `a 'data' block is declared but its dictionary '${fm.dataDictionary}' is missing.`,
        })
      } else {
        const parsed = parseDataDictionary(await readFile(dataMd, "utf8"))
        if (!parsed.ok) {
          findings.push({
            scope: "data",
            level: "error",
            message: `dictionary '${fm.dataDictionary}' is not readable: ${parsed.error}`,
          })
        }
      }
    }

    // 4a. The app's scripts must honour the daemon-provided data dir, or a
    //     relocation leaves them writing to the old place (warning only).
    if (fm.dataDeclared) {
      const envWarning = dataDirEnvWarning(await scanDataDirEnvUsage(appDir))
      if (envWarning !== undefined) {
        findings.push({ scope: "data", level: "warning", message: envWarning })
      }
    }

    // 4b. "Example followed, real config ignored": the EXAMPLE must exist in
    // the code dir, and the REAL config must NOT sit in the code dir unless
    // git ignores it (it belongs in the data dir).
    if (fm.dataConfig !== undefined) {
      const { example, file } = fm.dataConfig
      const examplePath = join(appDir, example)
      if (!(await pathExists(examplePath))) {
        findings.push({
          scope: "data.config",
          level: "error",
          message:
            `data.config.example '${example}' is declared but ${examplePath} is missing. ` +
            `Ship the example in the app's code dir.`,
        })
      }
      const realPath = join(appDir, file)
      if (
        (await pathExists(realPath)) &&
        !(await isGitIgnored(appDir, file))
      ) {
        findings.push({
          scope: "data.config",
          level: "error",
          message:
            `data.config.file '${file}' exists in the app's code dir (${realPath}) and is not git-ignored. ` +
            `The real config belongs in the data dir; only the example (${example}) belongs in code. ` +
            `Move it out or add '${file}' to .gitignore.`,
        })
      }
    }

    verifyCommand = fm.verifyCommand
  }

  // 5. The verify umbrella — run last, only if the frontmatter was readable.
  let verifyExit: number | null = null
  if (appLoaded && verifyCommand !== undefined) {
    const argv = verifyCommand.trim().split(/\s+/)
    const run = await runVerify(appDir, argv)
    verifyExit = run.exitCode
    if (run.stdout.trim() !== "") {
      process.stdout.write(run.stdout)
    }
    if (run.timedOut) {
      findings.push({
        scope: "verify",
        level: "error",
        message: `verify command timed out after ${VERIFY_TIMEOUT_MS}ms.`,
      })
    } else if (verifyExit !== 0) {
      findings.push({
        scope: "verify",
        level: "error",
        message: `verify command exited with code ${verifyExit}.`,
      })
    }
  }

  const ok = findings.every((f) => f.level !== "error")
  return { ok, findings, verifyExit, appLoaded }
}

export async function runAppValidate(args: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    strict: false,
    options: {
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  })

  if (values.help) {
    process.stdout.write(`${USAGE}\n`)
    return 0
  }

  const dirArg = positionals[0] ?? "."
  const appDir = resolve(process.cwd(), expandHome(dirArg))

  const { ok, findings, verifyExit } = await collectAppFindings(appDir)

  if (values.json) {
    process.stdout.write(JSON.stringify({ ok, findings }, null, 2) + "\n")
  } else if (ok) {
    process.stdout.write(
      `agentproto: ${appDir} is a valid agentproto app` +
        (verifyExit !== null ? ` (verify exit 0)\n` : "\n"),
    )
  } else {
    for (const f of findings) {
      process.stderr.write(`[${f.level}] ${f.scope}: ${f.message}\n`)
    }
    process.stderr.write(
      `agentproto: ${appDir} has ${findings.length} finding(s).\n`,
    )
  }

  if (!ok) {
    // Propagate the verify command's own exit code when it is the sole
    // failure; anything else is a validate finding (exit 1).
    if (
      verifyExit !== null &&
      verifyExit !== 0 &&
      findings.every((f) => f.scope === "verify")
    ) {
      return verifyExit
    }
    return 1
  }
  return 0
}

/**
 * Run the verify command as an argv vector — no shell — with cwd = appDir,
 * a 10-minute cap, and captured stdout. Returns the real exit code (1 on
 * spawn failure or timeout, with `timedOut` distinguishing the latter).
 */
function runVerify(
  cwd: string,
  argv: readonly string[],
): Promise<{ exitCode: number; stdout: string; timedOut: boolean }> {
  return new Promise((resolveRun) => {
    const child = spawn(argv[0] ?? "", argv.slice(1), {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
    })
    let stdout = ""
    let timedOut = false
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString()
    })
    const timer = setTimeout(() => {
      timedOut = true
      child.kill("SIGKILL")
    }, VERIFY_TIMEOUT_MS)
    child.once("error", () => {
      clearTimeout(timer)
      resolveRun({ exitCode: 1, stdout, timedOut: false })
    })
    child.once("exit", (code) => {
      clearTimeout(timer)
      resolveRun({ exitCode: timedOut ? 1 : code ?? 0, stdout, timedOut })
    })
  })
}
