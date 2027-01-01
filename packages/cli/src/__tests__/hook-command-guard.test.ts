/**
 * `agentproto hook command-guard`: the SessionStart hook that puts the command
 * guard shims on the PATH of a Claude Desktop session. Its output is checked by
 * sourcing it in real shells, in a temp HOME whose path holds a space and a quote.
 */
import { spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { runHook } from "../commands/hook.js"
import { runHookInstall, setCommandGuardHook } from "../commands/hook-install.js"

let root: string
let shims: string
let envFile: string
let stdout: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "hook-guard-"))
  const home = join(root, "my home's")
  shims = join(home, ".agentproto", "shims")
  envFile = join(root, "env file.sh")
  mkdirSync(shims, { recursive: true })
  for (const name of ["pnpm", "gh"]) writeShim(name, process.execPath)
  vi.stubEnv("HOME", home)
  vi.stubEnv("AGENTPROTO_HOME", undefined)
  stdout = ""
  vi.spyOn(process.stdout, "write").mockImplementation(chunk => {
    stdout += String(chunk)
    return true
  })
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

function writeShim(name: string, node: string): void {
  writeFileSync(join(shims, name), `#!${node}\n"use strict"\n`)
  chmodSync(join(shims, name), 0o755)
}

/** One SessionStart. Always checks the two promises of a hook: exit 0, silent stdout. */
async function fire(args: string[] = [], env: Record<string, string | undefined> = {}): Promise<string> {
  const code = await runHook(["command-guard", ...args], {
    env: { CLAUDE_ENV_FILE: envFile, ...env },
    readStdin: async () => JSON.stringify({ hook_event_name: "SessionStart", source: "startup" }),
  })
  expect(code).toBe(0)
  expect(stdout).toBe("")
  return existsSync(envFile) ? readFileSync(envFile, "utf8") : ""
}

const SHELLS = ["/bin/sh", "/bin/bash", "/bin/zsh"].filter(existsSync)
const BASE_PATH = "/usr/bin:/bin"

/** Source the env file `times` in `shell`, then print `script`. */
function sourced(shell: string, script: string, times = 1, env: Record<string, string> = {}): string {
  const r = spawnSync(shell, ["-c", `${`. "$ENV_FILE"; `.repeat(times)}${script}`], {
    encoding: "utf8",
    // An empty HOME: the machine's own shell startup files must not touch PATH.
    env: { HOME: root, PATH: BASE_PATH, ENV_FILE: envFile, ...env },
  })
  expect(r.stderr).toBe("")
  expect(r.status).toBe(0)
  return r.stdout.trim()
}

const PRINT =
  'printf "%s\\n" "$PATH" "$AGENTPROTO_COMMAND_GUARD_CALLER" "$AGENTPROTO_COMMAND_GUARD_TOP_WAIT" "$AGENTPROTO_GH_PROVENANCE" "${AGENTPROTO_COMMAND_GUARD-unset}"'

describe.skipIf(process.platform === "win32")("hook command-guard", () => {
  it.each(SHELLS)("%s: shims first on PATH, desktop caller, 90 s wait, gh untouched, no mode", async shell => {
    await fire()
    // No mode export: the shim reads its mode from the host config file, so the
    // block must not advertise a variable that controls nothing.
    expect(sourced(shell, PRINT).split("\n")).toEqual([`${shims}:${BASE_PATH}`, "desktop", "90", "0", "unset"])
    expect(sourced(shell, "command -v pnpm")).toBe(join(shims, "pnpm"))
  })

  it.each(SHELLS)("%s: sourcing twice adds the shims once, and follows the PATH of the moment", async shell => {
    await fire()
    expect(sourced(shell, 'printf "%s" "$PATH"', 2)).toBe(`${shims}:${BASE_PATH}`)
    expect(sourced(shell, 'printf "%s" "$PATH"', 2, { PATH: "/later/bin:/usr/bin" })).toBe(`${shims}:/later/bin:/usr/bin`)
  })

  it("writes once over startup, resume, clear and compact", async () => {
    const first = await fire()
    expect(first).toContain("AGENTPROTO_COMMAND_GUARD_CALLER=desktop")
    expect(await fire()).toBe(first)
    expect(await fire()).toBe(first)
  })

  it("keeps what the env file already holds, even without a final newline", async () => {
    writeFileSync(envFile, "export OTHER='a b'")
    const text = await fire()
    expect(text.startsWith("export OTHER='a b'\n")).toBe(true)
    expect(sourced("/bin/sh", 'printf "%s|%s" "$OTHER" "$AGENTPROTO_COMMAND_GUARD_CALLER"')).toBe("a b|desktop")
  })

  it("drops the legacy mode export an older block left, whatever --mode says", async () => {
    // A file written by the previous version of this hook still exports the mode
    // variable. The shim ignores it, so the new block removes it.
    writeFileSync(envFile, `# >>> agentproto command guard >>>\nexport AGENTPROTO_COMMAND_GUARD=observe\n# <<< agentproto command guard <<<\n`)
    await fire(["--mode", "configured"])
    expect(sourced("/bin/sh", PRINT).split("\n").at(-1)).toBe("unset")

    rmSync(envFile)
    await fire()
    expect(sourced("/bin/sh", PRINT).split("\n").at(-1)).toBe("unset")
    // Both modes write the same block now, and re-running appends nothing.
    const once = await fire(["--mode", "configured"])
    expect(await fire(["--mode", "configured"])).toBe(once)
    expect(await fire()).toBe(once)
  })

  it("writes nothing without an env file, inside an agentproto session, or with the guard off", async () => {
    expect(await fire()).not.toBe("")
    rmSync(envFile)
    expect(await fire([], { CLAUDE_ENV_FILE: undefined })).toBe("")
    expect(await fire([], { AGENTPROTO_SESSION_ID: "sess_1" })).toBe("")
    expect(await fire([], { AGENTPROTO_COMMAND_GUARD: "off" })).toBe("")
  })

  it("writes nothing when the shims, or the node of any of them, are missing", async () => {
    expect(await fire()).not.toBe("")
    rmSync(envFile)
    writeShim("gh", "/gone/bin/node")
    expect(await fire()).toBe("")
    rmSync(shims, { recursive: true })
    expect(await fire()).toBe("")
  })

  it("still exits 0 on a bad flag or an unwritable env file", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true)
    expect(await fire(["--nope"])).toBe("")
    expect(await fire(["--mode", "bogus"])).toBe("")
    await fire([], { CLAUDE_ENV_FILE: join(root, "missing", "env.sh") })
  })
})

describe("hook install --command-guard", () => {
  const settings = (): string => join(root, "settings.json")
  const commands = (): string[] =>
    (JSON.parse(readFileSync(settings(), "utf8")).hooks.SessionStart as { hooks: { command: string }[] }[]).flatMap(e =>
      e.hooks.map(h => h.command),
    )
  const install = (...args: string[]): Promise<number> =>
    runHookInstall(["--host", "claude-desktop", "--settings", settings(), ...args], { env: {}, out: () => {}, err: () => {} })

  it("is opt-in, switches mode in place, and survives a plain re-install", async () => {
    await install()
    expect(commands()).toEqual(["agentproto hook inbox"])
    expect(await install("--command-guard", "observe")).toBe(0)
    expect(commands()).toEqual(["agentproto hook inbox", "agentproto hook command-guard"])
    await install()
    expect(commands()).toEqual(["agentproto hook inbox", "agentproto hook command-guard"])
    await install("--command-guard", "configured")
    expect(commands()).toEqual(["agentproto hook inbox", "agentproto hook command-guard --mode configured"])
  })

  it("--command-guard off removes the hook and nothing else", async () => {
    await install("--command-guard", "observe")
    await install("--command-guard", "off")
    expect(commands()).toEqual(["agentproto hook inbox"])
  })

  it("off leaves no empty hooks object, and a command that only starts alike", () => {
    const only = (command: string) => ({ hooks: { SessionStart: [{ hooks: [{ type: "command", command }] }] } })
    expect(setCommandGuardHook(only("agentproto hook command-guard --mode configured"), "off").settings).toEqual({})
    const other = only("agentproto hook command-guard-other")
    expect(setCommandGuardHook(other, "off")).toEqual({ settings: other, changed: false })
  })

  it("refuses an unknown value", async () => {
    expect(await install("--command-guard", "maybe")).toBe(2)
    expect(existsSync(settings())).toBe(false)
  })
})
