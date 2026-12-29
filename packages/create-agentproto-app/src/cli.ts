/**
 * `create-agentproto-app <dir> [--id ...] [--name ...] [--template react-ts] [--json]`
 *
 * Argv parsing + human/JSON reporting around the pure `scaffoldApp` op.
 */

import { parseArgs } from "node:util"
import { delimiter, join, relative } from "node:path"
import { existsSync } from "node:fs"

import { scaffoldApp } from "./scaffold.js"

const USAGE = `create-agentproto-app — scaffold an agentproto agent app

Usage:
  create-agentproto-app <dir> [--id <@scope/app-id>] [--name <display name>]
                              [--template react-ts|vanilla|book|trame] [--json]

<dir>:
  Target directory for the new app. Must not exist, or must be empty.

--id <@scope/app-id>:
  App id written to .agentproto/APP.md. Defaults to the target directory's
  slug (no scope).

--name <display name>:
  Human-readable app name. Defaults to a title-cased slug.

--template <name>:
  Scaffold template: "react-ts" (default, a Vite + TanStack ui/ source
  project), "vanilla" (a single hand-written .agentproto/ui/index.html, no
  ui/ dir, nothing to install or build), or "book" (vanilla's shape plus the
  APP.md "book contract" — category: book + a library.books entry — and a
  .claude/skills/install-agentproto-app/ skill for tier-1 installs), or
  "trame" (a minimal app with no package.json: one agent, one workflow with
  a gate step, a single-file UI stage board, a data dictionary and a
  scripts/verify.mjs check — nothing to install).

Scaffolds a .agentproto/ shell (APP.md, one agent, one workflow); the default
template adds a Vite + TanStack Router + TanStack Query ui/ project. The next
steps use the \`agentproto\` command; if you do not have it yet:
  npm i -g @agentproto/cli`

/** True when `pnpm` is a command on this machine's PATH. */
function pnpmOnPath(env: NodeJS.ProcessEnv = process.env): boolean {
  const names = process.platform === "win32" ? ["pnpm.cmd", "pnpm.exe", "pnpm"] : ["pnpm"]
  return (env["PATH"] ?? env["Path"] ?? "").split(delimiter).some((dir) => dir !== "" && names.some((n) => existsSync(join(dir, n))))
}

/**
 * The install command the next steps show for the `react-ts` template: pnpm
 * when it is installed, otherwise plain npm in `ui/` (a machine with only Node
 * has no pnpm, and `agentproto app build` follows the lockfile npm leaves).
 */
export function installCommand(hasPnpm: boolean): string {
  return hasPnpm ? "pnpm install" : "npm install --prefix ui"
}

/** `create-agentproto-app <dir> [--id ...] [--name ...] [--template ...] [--json]`. */
export async function runCreateApp(argv: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    strict: false,
    options: {
      id: { type: "string" },
      name: { type: "string" },
      template: { type: "string" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  })

  if (values.help) {
    process.stdout.write(`${USAGE}\n`)
    return 0
  }

  const dir = positionals[0]
  if (!dir) {
    process.stderr.write(`create-agentproto-app: <dir> is required.\n${USAGE}\n`)
    return 2
  }

  const outcome = await scaffoldApp({
    targetDir: dir,
    id: typeof values.id === "string" ? values.id : undefined,
    name: typeof values.name === "string" ? values.name : undefined,
    template: typeof values.template === "string" ? values.template : undefined,
  })

  if (!outcome.ok) {
    process.stderr.write(`create-agentproto-app: ${outcome.message}\n`)
    return 2
  }

  const { result } = outcome
  if (values.json) {
    process.stdout.write(
      JSON.stringify(
        {
          appDir: result.appDir,
          id: result.id,
          name: result.name,
          slug: result.slug,
          template: result.template,
          fileCount: result.fileCount,
        },
        null,
        2,
      ) + "\n",
    )
    return 0
  }

  const rel = relative(process.cwd(), result.appDir)
  const cdLine = `  cd ${rel.length > 0 ? rel : "."}\n`
  const steps =
    result.template === "react-ts"
      ? [installCommand(pnpmOnPath()), "agentproto app dev ."]
      : result.template === "trame"
        ? ["node scripts/verify.mjs", "agentproto app serve ."]
        : ["agentproto app serve ."]
  const nextSteps =
    `Next steps:\n${cdLine}${steps.map((l) => `  ${l}\n`).join("")}\n` +
    "The agentproto command comes from the CLI: npm i -g @agentproto/cli\n" +
    (result.template === "react-ts"
      ? "The \"Ask the agent\" button runs the coding agent signed in on this machine (Codex or Claude Code), on its subscription:\n" +
        "sign in with `codex login` or `claude`, and make sure the daemon runs: `agentproto daemon start` (nothing to do if the install script already\n" +
        "started it), then `agentproto doctor` to check.\n"
      : "")
  process.stdout.write(
    `agentproto: scaffolded ${result.name} (${result.id}) -> ${result.appDir}\n` +
      `  ${result.fileCount} file(s) written from template '${result.template}'.\n\n` +
      nextSteps,
  )
  return 0
}
