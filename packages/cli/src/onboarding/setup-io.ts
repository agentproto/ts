/**
 * Real wiring for the `agentproto setup` wizard: `@clack/prompts` for the UI
 * and prompts, and each existing verb's own entrypoint for every change.
 *
 * Output routing: the clack UI writes through `uiStream`, bound to the
 * ORIGINAL stdout (stderr under --json), so it stays visible while a verb's
 * own stdout/stderr is being buffered behind a spinner.
 */

import { spawn } from "node:child_process"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname } from "node:path"
import { Writable } from "node:stream"
import * as clack from "@clack/prompts"
import { runWorkspace } from "../commands/workspace.js"
import { spawnNpmInherit } from "../registry/adapter-bootstrap.js"
import { binOnPath } from "../registry/acp-generic.js"
import { CLAUDE_CODE_OAUTH_SOURCE, claudeCodeReauth } from "../reauth/claude-code.js"
import { runConfig } from "../commands/config.js"
import { runInstall } from "../commands/install.js"
import { runAuth } from "../commands/auth.js"
import { ensureDaemon, runInstallMcp } from "../commands/install-mcp.js"
import { runInstallSkill } from "../commands/install-skill.js"
import { runLlm } from "../commands/llm.js"
import { modelsSummary } from "../commands/models.js"
import { findInstalledAppDir } from "../app-serve.js"
import { runFirstSession } from "./first-run-session.js"
import type { SetupChoice, SetupIO, SetupPrompts, SetupVerbs } from "./types.js"
import type { WizardDeps, WizardUi } from "./wizard.js"

type WriteCallback = (err?: Error | null) => void
type StreamWrite = (
  chunk: string | Uint8Array,
  encodingOrCb?: BufferEncoding | WriteCallback,
  cb?: WriteCallback,
) => boolean

function chunkText(chunk: string | Uint8Array): string {
  return typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8")
}

/** Swap `stream.write` for `sink` while `fn` runs. */
async function redirect<T>(streams: readonly NodeJS.WriteStream[], sink: (text: string) => void, fn: () => Promise<T>): Promise<T> {
  const originals = streams.map((s) => s.write)
  const replacement: StreamWrite = (chunk, encodingOrCb, cb) => {
    sink(chunkText(chunk))
    const done = typeof encodingOrCb === "function" ? encodingOrCb : cb
    done?.(null)
    return true
  }
  for (const s of streams) s.write = replacement
  try {
    return await fn()
  } finally {
    streams.forEach((s, i) => {
      const original = originals[i]
      if (original) s.write = original
    })
  }
}

function uiStreamFor(json: boolean): Writable {
  const target = json ? process.stderr : process.stdout
  const write = target.write.bind(target)
  return Object.assign(
    new Writable({
      write(chunk: string | Uint8Array, _enc, cb) {
        write(chunk)
        cb()
      },
    }),
    { isTTY: target.isTTY === true, columns: target.columns, rows: target.rows },
  )
}

function clackPrompts(output: Writable): SetupPrompts {
  // Clack resolves a cancelled prompt (Ctrl-C / Esc) to its cancel symbol.
  const orNull = <T extends boolean | string | string[]>(v: T | symbol): T | null => (typeof v === "symbol" ? null : v)
  const options = (choices: readonly SetupChoice[]) =>
    choices.map((c) => ({ value: c.value, label: c.label, ...(c.hint ? { hint: c.hint } : {}) }))
  return {
    confirm: async (message, initial) => orNull<boolean>(await clack.confirm({ message, initialValue: initial, output })),
    multiselect: async (message, choices, initial) =>
      orNull<string[]>(
        await clack.multiselect<string>({
          message,
          options: options(choices),
          initialValues: [...initial],
          required: false,
          output,
        }),
      ),
    select: async (message, choices) => orNull<string>(await clack.select<string>({ message, options: options(choices), initialValue: choices.find(c => c.default)?.value, output })),
    text: async (message, initial) =>
      orNull<string>(await clack.text({ message, initialValue: initial, defaultValue: initial, output })),
    password: async (message) => orNull<string>(await clack.password({ message, output })),
  }
}

/** `[file, args]` that run `script` in the USER's shell: a login shell on
 *  POSIX (profile-sourced PATH, so nvm/fnm/asdf resolve), cmd.exe on Windows. */
function userShellArgv(script: string): [string, string[]] {
  if (process.platform === "win32") {
    return [process.env["ComSpec"] ?? "cmd.exe", ["/d", "/s", "/c", script]]
  }
  const shell = process.env.SHELL && process.env.SHELL.trim() !== "" ? process.env.SHELL : "/bin/sh"
  return [shell, ["-lc", script]]
}

/**
 * Resolve the node/npm global prefix the USER's login shell would install
 * into. A GUI launcher or a minimal-PATH process can resolve a DIFFERENT
 * node/npm than the interactive shell (the nvm-vs-system trap, F4); probing
 * the login shell lets `updateCli` report the target so the user can veto
 * before the wrong global install is clobbered. `null` when the probe fails
 * or the platform has no login shell. Never rejects.
 */
function probeLoginShellNpm(): Promise<{ node: string; prefix: string } | null> {
  if (process.platform === "win32") return Promise.resolve(null)
  const script = 'printf "%s\\n%s\\n" "$(command -v node 2>/dev/null)" "$(npm prefix -g 2>/dev/null)"'
  return new Promise((resolve) => {
    let out = ""
    const child = spawn(...userShellArgv(script), { stdio: ["ignore", "pipe", "ignore"] })
    const timer = setTimeout(() => {
      child.kill()
      // SIGTERM can be ignored by a hung shell; escalate after a grace period
      // so we don't leak the child. Harmless either way since resolve(null)
      // already fired.
      setTimeout(() => child.kill("SIGKILL"), 1_000).unref()
      resolve(null)
    }, 5_000)
    child.stdout?.setEncoding("utf8").on("data", (c: string) => (out += c))
    child.once("error", () => {
      clearTimeout(timer)
      resolve(null)
    })
    child.once("exit", (code) => {
      clearTimeout(timer)
      if (code !== 0) return resolve(null)
      const [node, prefix] = out.trim().split("\n")
      resolve(node && prefix ? { node, prefix } : null)
    })
  })
}

function realVerbs(cwd: string): SetupVerbs {
  return {
    workspace: (args) => runWorkspace(args),
    daemon: async (args) => {
      const { runDaemon } = await import("../commands/daemon.js")
      return runDaemon(args)
    },
    ensureDaemon: () => ensureDaemon(true),
    install: (args) => runInstall(args, { nextSteps: false }),
    installClaudeCompanion: async () => {
      if (await binOnPath("claude")) return 0
      return spawnNpmInherit(["install", "-g", "--allow-scripts=@anthropic-ai/claude-code", "@anthropic-ai/claude-code"])
    },
    loginClaudeSubscription: async () => {
      const hasLogin = async () => {
        const login = await claudeCodeReauth.inspect()
        return login.loggedIn && (login.expiresAtMs === undefined || login.expiresAtMs > Date.now())
      }
      if (!await hasLogin()) {
        const code = await new Promise<number>((resolve) => {
          const child = spawn(...userShellArgv("claude auth login"), { stdio: "inherit" })
          child.once("error", () => resolve(1))
          child.once("exit", (status) => resolve(status ?? 1))
        })
        if (code !== 0 || !await hasLogin()) return 1
      }
      return runConfig(["set", "defaults.harnesses.claude-code.auth.source", CLAUDE_CODE_OAUTH_SOURCE])
    },
    auth: (args) => runAuth(args),
    installMcp: (args) => runInstallMcp(args),
    installSkill: (slug, args) => runInstallSkill(slug, args),
    llmEndpoints: (args) => runLlm(args),
    updateCli: async () => {
      // Always the registry (`@latest`), never a local folder — and run in the
      // user's shell so the version manager that owns their node/npm resolves,
      // reporting WHICH node/prefix it targets so they can veto the wrong one.
      const cmd = "npm i -g @agentproto/cli@latest"
      const target = await probeLoginShellNpm()
      const where = target
        ? `your login shell's node ${target.node} (global prefix ${target.prefix})`
        : `this process's node ${process.execPath}`
      process.stdout.write(
        `agentproto: installing @agentproto/cli@latest from npm with ${where}\n` +
          `  (never a local folder — re-run \`agentproto setup\` after this finishes)\n`,
      )
      return new Promise<number>((resolve) => {
        const child = spawn(...userShellArgv(cmd), { stdio: "inherit" })
        child.once("error", () => resolve(127))
        child.once("exit", (code) => resolve(code ?? 1))
      })
    },
    modelsSummary: () => modelsSummary(),
    firstRun: (slug, prompt, onLine) => runFirstSession(slug, prompt, onLine, { cwd }),
    appInstalled: (appId) => findInstalledAppDir(appId) !== undefined,
    appInstall: async (dir) => {
      const { runAppInstall } = await import("../commands/app.js")
      return runAppInstall([dir])
    },
    appInstallFromCatalog: async (appId) => {
      const { runAppInstall } = await import("../commands/app.js")
      return runAppInstall([appId])
    },
  }
}

export interface RealSetupOptions {
  /** Prompts allowed (TTY and not --yes). */
  interactive: boolean
  json: boolean
  cwd: string
}

export function createSetupIO(opts: RealSetupOptions): { io: SetupIO; ui: WizardUi; runtime: Pick<WizardDeps, "ledger" | "runQuietly" | "runStreaming" | "writeJson"> } {
  const output = uiStreamFor(opts.json)
  const logOpts = { output }
  const io: SetupIO = {
    interactive: opts.interactive,
    prompts: clackPrompts(output),
    log: {
      info: (m) => clack.log.info(m, logOpts),
      success: (m) => clack.log.success(m, logOpts),
      warn: (m) => clack.log.warn(m, logOpts),
      error: (m) => clack.log.error(m, logOpts),
      step: (m) => clack.log.step(m, logOpts),
      message: (m) => clack.log.message(m, logOpts),
    },
    verbs: realVerbs(opts.cwd),
  }
  const ui: WizardUi = {
    intro: (t) => clack.intro(t, logOpts),
    outro: (m) => clack.outro(m, logOpts),
    note: (m, t) => clack.note(m, t, logOpts),
    spinner: () => {
      // Off a terminal (piped, CI) spinner frames are just escape noise.
      if (Reflect.get(output, "isTTY") !== true) {
        return {
          start: () => undefined,
          stop: (m) => clack.log.success(m, logOpts),
          error: (m) => clack.log.error(m, logOpts),
        }
      }
      const s = clack.spinner({ output })
      return { start: (m) => s.start(m), stop: (m) => s.stop(m), error: (m) => s.error(m) }
    },
  }
  const stdout = process.stdout
  const stderr = process.stderr
  return {
    io,
    ui,
    runtime: {
      ledger: {
        read: (path) => readFile(path, "utf8").catch(() => null),
        write: async (path, text) => {
          await mkdir(dirname(path), { recursive: true })
          await writeFile(path, text, "utf8")
        },
      },
      runQuietly: async (fn) => {
        let captured = ""
        const value = await redirect([stdout, stderr], (t) => (captured += t), fn)
        return { value, output: captured }
      },
      runStreaming: (fn) => {
        if (!opts.json) return fn()
        const toStderr = stderr.write.bind(stderr)
        return redirect([stdout], (t) => toStderr(t), fn)
      },
      writeJson: (text) => stdout.write(text),
    },
  }
}
