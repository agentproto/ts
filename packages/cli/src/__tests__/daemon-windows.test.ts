/**
 * `agentproto daemon` on Windows — the schtasks path. Everything here is
 * hermetic: the schtasks runner is injected (the real `schtasks` never
 * runs), and the two file/string renderers are pure. We assert the exact
 * schtasks argv and the launcher-body / /TR construction, not Task
 * Scheduler's behaviour.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { tmpdir } from "node:os"
import { describe, it, expect, vi, afterEach } from "vitest"
import {
  SCHTASKS_TASK_NAME,
  WIN_SUPERVISOR_VERSION_MARKER,
  extractWinLauncherPath,
  isCurrentWinSupervisorScript,
  parseCmdSetPath,
  refreshWinLauncherPathIfNeeded,
  detectWinDaemonMode,
  renderSchtasksTr,
  renderWinDaemonScript,
  renderWinStartupShim,
  renderWinSupervisorForHome,
  renderWinSupervisorScript,
  schtasksTaskScriptPath,
  runWinInstall,
  runWinUninstall,
  runWinStart,
  runWinRestart,
  runWinStop,
  runWinStatus,
  winDaemonInstallCommand,
  winDaemonShimCommand,
  winExecutionPolicyBlocksScripts,
  winStartupScriptPath,
  winLegacyStartupScriptPath,
  winStopMarkerPath,
  winSupervisorScriptPath,
  winTaskDefinitionUsesSupervisor,
  type SchtasksFn,
} from "../commands/daemon.js"

const tempHomes: string[] = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const home of tempHomes.splice(0)) rmSync(home, { recursive: true, force: true })
})

/** Each test gets its own throwaway HOME so no real launcher file is ever
 *  written to the developer's `~/.agentproto`. */
function tempHome(): string {
  const home = mkdtempSync(join(tmpdir(), "agentproto-daemon-win-"))
  tempHomes.push(home)
  return home
}

function captureStdout(): { chunks: string[]; restore: () => void } {
  const chunks: string[] = []
  const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    chunks.push(String(chunk))
    return true
  })
  return { chunks, restore: () => spy.mockRestore() }
}

function captureStderr(): { chunks: string[]; restore: () => void } {
  const chunks: string[] = []
  const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    chunks.push(String(chunk))
    return true
  })
  return { chunks, restore: () => spy.mockRestore() }
}

describe("winDaemonInstallCommand", () => {
  it("cites the .cmd shim when a Restricted/AllSigned policy blocks the .ps1 shim", () => {
    expect(winExecutionPolicyBlocksScripts("Restricted")).toBe(true)
    expect(winExecutionPolicyBlocksScripts("AllSigned\n")).toBe(true)
    expect(winExecutionPolicyBlocksScripts("RemoteSigned")).toBe(false)
    expect(winExecutionPolicyBlocksScripts("Bypass")).toBe(false)
    expect(winExecutionPolicyBlocksScripts(null)).toBe(false)
    expect(winDaemonInstallCommand("Restricted")).toBe("agentproto.cmd daemon install")
    expect(winDaemonInstallCommand("AllSigned")).toBe("agentproto.cmd daemon install")
    expect(winDaemonInstallCommand("RemoteSigned")).toBe("agentproto daemon install")
    expect(winDaemonInstallCommand(null)).toBe("agentproto daemon install")
  })

  it("rewrites start and restart hints too, not just install", () => {
    expect(winDaemonShimCommand("agentproto daemon start", "Restricted")).toBe("agentproto.cmd daemon start")
    expect(winDaemonShimCommand("agentproto daemon restart", "AllSigned")).toBe("agentproto.cmd daemon restart")
    expect(winDaemonShimCommand("agentproto daemon start", "RemoteSigned")).toBe("agentproto daemon start")
  })

  it("never double-rewrites a hint that already names the .cmd shim", () => {
    expect(winDaemonShimCommand("agentproto.cmd daemon install", "Restricted")).toBe(
      "agentproto.cmd daemon install",
    )
    expect(winDaemonShimCommand("agentproto.cmd daemon start", "AllSigned")).toBe(
      "agentproto.cmd daemon start",
    )
    expect(winDaemonShimCommand("agentproto.cmd daemon restart", "Restricted")).toBe(
      "agentproto.cmd daemon restart",
    )
  })
})

describe("renderSchtasksTr", () => {
  it("runs the hidden wscript supervisor with a quoted path (spaces work)", () => {
    expect(renderSchtasksTr("C:\\Users\\Some User\\.agentproto\\agentproto-daemon.vbs")).toBe(
      'wscript.exe //B //Nologo "C:\\Users\\Some User\\.agentproto\\agentproto-daemon.vbs"',
    )
  })
})

describe("renderWinSupervisorScript", () => {
  it("runs the cmd launcher hidden, waits, restarts only non-zero exits with capped backoff and honors the stop marker", () => {
    const vbs = renderWinSupervisorScript({
      launcherPath: "C:\\Users\\Some User\\.agentproto\\agentproto-daemon.cmd",
      stopMarkerPath: "C:\\Users\\Some User\\.agentproto\\agentproto-daemon.stopped",
      logPath: "C:\\Users\\Some User\\.agentproto\\daemon.log",
    })
    expect(vbs).toContain(WIN_SUPERVISOR_VERSION_MARKER)
    expect(vbs).toContain("launcher = \"C:\\Users\\Some User\\.agentproto\\agentproto-daemon.cmd\"")
    expect(vbs).toContain("shell.Run(launchCommand, 0, True)")
    expect(vbs).toContain("If exitCode = 0 Then WScript.Quit 0")
    expect(vbs).toContain("restartDelayMs = 2000")
    expect(vbs).toContain('DateDiff("s", startedAt, Now) >= 60')
    expect(vbs).toContain("If restartDelayMs > 60000 Then restartDelayMs = 60000")
    expect(vbs).toContain("WScript.Sleep slice")
    expect(vbs).toContain("If fso.FileExists(stopMarker) Then WScript.Quit 0")
    expect(vbs).toContain("fso.OpenTextFile(logFile, 8, True)")
    // A stop from an earlier session is cleared when a supervisor starts (logon), before the loop.
    const clear = vbs.indexOf("fso.DeleteFile stopMarker, True")
    expect(clear).toBeGreaterThan(-1)
    expect(clear).toBeLessThan(vbs.indexOf("\r\nDo\r\n"))
    expect(isCurrentWinSupervisorScript(vbs)).toBe(true)
  })

  it("escapes embedded quotes and detects legacy simple Startup shims as stale", () => {
    expect(renderWinSupervisorForHome("C:\\Users\\a\"b", "C:\\launcher.cmd")).toContain('launcher = "C:\\launcher.cmd"')
    expect(isCurrentWinSupervisorScript("Set shell = CreateObject(\"WScript.Shell\")\r\nshell.Run ..., 0, False\r\n")).toBe(false)
  })
})

describe("parseCmdSetPath", () => {
  it("selects the PATH= line and ignores the PATHEXT= line `set PATH` also prints", () => {
    const out = "PATH=C:\\Windows\\system32;C:\\Users\\u\\.local\\bin\r\nPATHEXT=.COM;.EXE;.BAT;.CMD\r\n"
    expect(parseCmdSetPath(out)).toBe("C:\\Windows\\system32;C:\\Users\\u\\.local\\bin")
  })

  it("returns null when there is no PATH line, and an empty PATH is null", () => {
    expect(parseCmdSetPath("FOO=bar\r\n")).toBeNull()
    expect(parseCmdSetPath("PATH=\r\nPATHEXT=.EXE\r\n")).toBeNull()
  })
})

describe("renderWinDaemonScript", () => {
  it("only previews supported values and redacts their contents", () => {
    const script = renderWinDaemonScript(["node", "serve"], "log", undefined, undefined, {
      GOOD: "private-fixture-value",
      UNSUPPORTED: "%EXPANDED%",
    }, true)
    expect(script).toContain('set "GOOD=[redacted]"')
    expect(script).not.toContain("private-fixture-value")
    expect(script).not.toContain("UNSUPPORTED")
  })

  it("quotes args with spaces and redirects stdout+stderr into daemon.log", () => {
    const body = renderWinDaemonScript(
      ["C:\\Program Files\\node.exe", "C:\\cli.mjs", "serve", "--port", "18790"],
      "C:\\Users\\u\\.agentproto\\daemon.log",
    )
    expect(body).toBe(
      '@echo off\nchcp 65001 > nul\ncd /d "%USERPROFILE%"\n"C:\\Program Files\\node.exe" C:\\cli.mjs serve --port 18790 >> "C:\\Users\\u\\.agentproto\\daemon.log" 2>&1\n',
    )
  })

  it("switches the console to UTF-8 before any non-ASCII path so cmd reads the file back as written (accents in the user profile)", () => {
    const acct = "C:\\Users\\MathildeDugué\\.agentproto\\daemon.log"
    const body = renderWinDaemonScript(
      ["C:\\Program Files\\nodejs\\node.exe", "C:\\Users\\MathildeDugué\\cli.mjs", "serve"],
      acct,
      "C:\\Users\\MathildeDugué\\work",
    )
    const lines = body.split("\n")
    expect(lines[0]).toBe("@echo off")
    // chcp must precede every line carrying a non-ASCII path.
    expect(lines[1]).toBe("chcp 65001 > nul")
    expect(lines[2]).toBe('cd /d "C:\\Users\\MathildeDugué\\work"')
    expect(body).toContain("MathildeDugué\\cli.mjs")
    expect(body).toContain(`>> "${acct}" 2>&1`)
  })

  it("doubles embedded quotes so cmd keeps them literal", () => {
    expect(renderWinDaemonScript(["--allow-origin", 'a "b"'], "log")).toContain('--allow-origin ')
    expect(renderWinDaemonScript(["--allow-origin", 'a "b"'], "log")).toContain('"a ""b"""')
  })

  it("starts with a cd /d so the daemon never runs from C:\\Windows\\System32 (WIN11 field test 2026-09-30: System32 runtime.json EPERM)", () => {
    const noWorkspace = renderWinDaemonScript(["node", "cli.mjs", "serve"], "log")
    expect(noWorkspace.split("\n")[2]).toBe('cd /d "%USERPROFILE%"')

    const withWorkspace = renderWinDaemonScript(["node", "cli.mjs", "serve"], "log", "C:\\ws\\mine")
    expect(withWorkspace.split("\n")[2]).toBe('cd /d "C:\\ws\\mine"')

    const quoted = renderWinDaemonScript(["node", "cli.mjs", "serve"], "log", 'C:\\a "b"')
    expect(quoted.split("\n")[2]).toBe('cd /d "C:\\a ""b"""')
  })

  it("bakes a fresh PATH as a set line when given one (the Windows self-heal)", () => {
    const body = renderWinDaemonScript(
      ["node", "cli.mjs", "serve"],
      "log",
      undefined,
      "C:\\Windows\\System32;C:\\Users\\u\\.local\\bin",
    )
    const lines = body.split("\n")
    expect(lines[2]).toBe('cd /d "%USERPROFILE%"')
    expect(lines[3]).toBe('set "PATH=C:\\Windows\\System32;C:\\Users\\u\\.local\\bin"')
  })

  it("omits the set line without a PATH (inherits the logon session)", () => {
    expect(renderWinDaemonScript(["node", "cli.mjs", "serve"], "log")).not.toContain("set \"PATH=")
  })

  it("renders daemon.env keys and keeps PATH/HOME inherited (same filter as plist/unit)", () => {
    const body = renderWinDaemonScript(
      ["node", "cli.mjs", "serve"],
      "log",
      undefined,
      "C:\\bin",
      {
        AGENTPROTO_OPERATOR_APPS: "@example/console",
        PATH: "ignored",
        HOME: "ignored",
        "BAD-KEY": "x",
        MULTILINE: "a\nb",
        QUOTED: 'say "hi"',
        PERCENT: "%USERPROFILE%",
      },
    )
    const lines = body.split("\n")
    expect(lines[3]).toBe('set "PATH=C:\\bin"')
    expect(lines[4]).toBe('set "AGENTPROTO_OPERATOR_APPS=@example/console"')
    expect(body).not.toContain("HOME=")
    expect(body).not.toContain("BAD-KEY")
    expect(body).not.toContain("MULTILINE")
    expect(body).not.toContain("QUOTED")
    expect(body).not.toContain("PERCENT")
  })
})

describe("winTaskDefinitionUsesSupervisor", () => {
  it("matches the hidden WScript action, not a profile path containing wscript", () => {
    expect(winTaskDefinitionUsesSupervisor(
      '<Task><Command>wscript.exe</Command><Arguments>//B //Nologo "agentproto-daemon.vbs"</Arguments></Task>',
    )).toBe(true)
    expect(winTaskDefinitionUsesSupervisor(
      '<Task><Actions><Exec><Command>C:\\Users\\wscriptuser\\.agentproto\\agentproto-daemon.cmd</Command></Exec></Actions></Task>',
    )).toBe(false)
  })
})

describe("refreshWinLauncherPathIfNeeded", () => {
  const home = "C:\\Users\\u"
  const launcher = () => schtasksTaskScriptPath(home)

  function scriptWith(path?: string): string {
    return renderWinDaemonScript(["node", "cli.mjs", "serve"], "log", undefined, path)
  }

  it("extractWinLauncherPath round-trips the baked PATH, null when absent", () => {
    expect(extractWinLauncherPath(scriptWith("a;b"))).toBe("a;b")
    expect(extractWinLauncherPath(scriptWith())).toBeNull()
  })

  it("rewrites only the PATH line, keeping argv/cd/chcp intact", async () => {
    const writes: Array<{ path: string; data: string }> = []
    const changed = await refreshWinLauncherPathIfNeeded({
      home,
      freshPath: "C:\\fresh;D:\\bin",
      readFile: async () => scriptWith("C:\\stale"),
      writeFile: async (path, data) => {
        writes.push({ path, data })
      },
    })
    expect(changed).toBe(true)
    expect(writes).toHaveLength(1)
    expect(writes[0]?.path).toBe(launcher())
    const data = writes[0]?.data ?? ""
    expect(extractWinLauncherPath(data)).toBe("C:\\fresh;D:\\bin")
    expect(data).toContain('chcp 65001 > nul')
    expect(data).toContain("node cli.mjs serve")
  })

  it("inserts the set line after chcp when the launcher had none", async () => {
    let written = ""
    const changed = await refreshWinLauncherPathIfNeeded({
      home,
      freshPath: "C:\\fresh",
      readFile: async () => scriptWith(),
      writeFile: async (_p, data) => {
        written = data
      },
    })
    expect(changed).toBe(true)
    expect(written.split("\n")[1]).toBe("chcp 65001 > nul")
    expect(written.split("\n")[2]).toBe('set "PATH=C:\\fresh"')
  })

  it("no-ops when unchanged, when the launcher is missing, or when the probe failed", async () => {
    const writeFile = vi.fn(async () => {})
    expect(
      await refreshWinLauncherPathIfNeeded({
        home,
        freshPath: "a;b",
        readFile: async () => scriptWith("a;b"),
        writeFile,
      }),
    ).toBe(false)
    expect(
      await refreshWinLauncherPathIfNeeded({
        home,
        freshPath: "a;b",
        readFile: async () => {
          throw new Error("ENOENT")
        },
        writeFile,
      }),
    ).toBe(false)
    expect(
      await refreshWinLauncherPathIfNeeded({
        home,
        freshPath: null,
        readFile: async () => scriptWith("a"),
        writeFile,
      }),
    ).toBe(false)
    expect(writeFile).not.toHaveBeenCalled()
  })
})

describe("runWinInstall", () => {
  it("creates a per-user ONLOGON task naming the launcher, then starts it", async () => {
    const home = tempHome()
    try {
    const calls: string[][] = []
    const fakeRuns: SchtasksFn = async args => {
      calls.push(args)
      return { code: 0, stdout: "SUCCESS", stderr: "" }
    }
    const out = captureStdout()
    const code = await runWinInstall([], fakeRuns, home)
    out.restore()

    expect(code).toBe(0)
    expect(calls).toHaveLength(2)
    const first = calls[0]
    if (!first) throw new Error("no create call recorded")
    const esc = (i: number): string => {
      const v = first[i]
      expect(v).toBeDefined()
      return v as string
    }
    expect(esc(0)).toBe("/Create")
    expect(first).toContain("/TN")
    const tnIdx = first.indexOf("/TN")
    expect(esc(tnIdx + 1)).toBe(SCHTASKS_TASK_NAME)
    expect(first).toContain("/SC")
    expect(esc(first.indexOf("/SC") + 1)).toBe("ONLOGON")
    expect(first).toContain("/F")
    // /TR runs the hidden wscript supervisor, never the .cmd directly.
    const tr = esc(first.indexOf("/TR") + 1)
    expect(tr).toBe(renderSchtasksTr(winSupervisorScriptPath(home)))
    expect(tr).toContain("wscript.exe //B //Nologo")
    expect(tr).toContain("agentproto-daemon.vbs")
    expect(calls[1]).toEqual(["/Run", "/TN", SCHTASKS_TASK_NAME])
    expect(out.chunks.join("")).toContain("scheduled task")

    // Launcher + hidden supervisor both exist; the supervisor body is current.
    expect(existsSync(schtasksTaskScriptPath(home))).toBe(true)
    const supervisorPath = winSupervisorScriptPath(home)
    expect(existsSync(supervisorPath)).toBe(true)
    const supervisor = readFileSync(supervisorPath, "utf16le")
    expect(supervisor).toBe("\ufeff" + renderWinSupervisorForHome(home, schtasksTaskScriptPath(home)))
    expect(isCurrentWinSupervisorScript(supervisor)).toBe(true)
    expect(existsSync(winStopMarkerPath(home))).toBe(false)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it("reports the captured node/entry/source so a local-folder install is visible", async () => {
    const home = tempHome()
    try {
      const fake: SchtasksFn = async () => ({ code: 0, stdout: "", stderr: "" })
      const out = captureStdout()
      const code = await runWinInstall([], fake, home)
      out.restore()

      expect(code).toBe(0)
      const text = out.chunks.join("")
      expect(text).toContain("service will run:")
      expect(text).toContain("node:")
      expect(text).toContain("source:")
      // This test runs under vitest (a node_modules entry) ⇒ published, so
      // the local-folder warning must NOT fire.
      expect(text).toContain("published npm install")
      expect(text).not.toContain("LOCAL FOLDER")
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it("--dry-run prints the command without calling schtasks", async () => {
    const home = tempHome()
    try {
      let invoked = false
      const fake: SchtasksFn = async () => {
        invoked = true
        return { code: 0, stdout: "", stderr: "" }
      }
      const out = captureStdout()
      const code = await runWinInstall(["--dry-run"], fake, home)
      out.restore()

      expect(code).toBe(0)
      expect(invoked).toBe(false)
      expect(out.chunks.join("")).toContain(schtasksTaskScriptPath(home))
      expect(out.chunks.join("")).toContain(winSupervisorScriptPath(home))
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it("task install removes legacy Startup launchers and clears the stop marker (never two autostarts)", async () => {
    const home = tempHome()
    const appData = join(home, "AppData", "Roaming")
    const legacy = winLegacyStartupScriptPath(home, appData)
    const startup = winStartupScriptPath(home, appData)
    mkdirSync(dirname(legacy), { recursive: true })
    writeFileSync(legacy, "@echo off")
    writeFileSync(startup, "Set shell = CreateObject(\"WScript.Shell\")\r\n")
    mkdirSync(dirname(winStopMarkerPath(home)), { recursive: true })
    writeFileSync(winStopMarkerPath(home), "stopped")
    const fake: SchtasksFn = async () => ({ code: 0, stdout: "", stderr: "" })
    const out = captureStdout()
    try {
      const code = await runWinInstall([], fake, home, { appData })
      expect(code).toBe(0)
      expect(existsSync(legacy)).toBe(false)
      expect(existsSync(startup)).toBe(false)
      expect(existsSync(winStopMarkerPath(home))).toBe(false)
      expect(isCurrentWinSupervisorScript(readFileSync(winSupervisorScriptPath(home), "utf16le"))).toBe(true)
    } finally {
      out.restore()
    }
  })
})

describe("runWinUninstall / start / restart / stop", () => {
  it("uninstall queries first, then ends and deletes with /F; already-absent is idempotent", async () => {
    const calls: string[][] = []
    let present = true
    const fake: SchtasksFn = async args => {
      calls.push(args)
      if (args[0] === "/Query" && !present) {
        return { code: 1, stdout: "", stderr: "ERROR: The system cannot find the file specified.\n" }
      }
      return { code: 0, stdout: "deleted", stderr: "" }
    }
    let out = captureStdout()
    expect(await runWinUninstall(fake, { home: tempHome() })).toBe(0)
    out.restore()
    expect(calls).toEqual([
      ["/Query", "/TN", SCHTASKS_TASK_NAME],
      ["/End", "/TN", SCHTASKS_TASK_NAME],
      ["/Delete", "/TN", SCHTASKS_TASK_NAME, "/F"],
    ])

    calls.length = 0
    present = false
    out = captureStdout()
    expect(await runWinUninstall(fake, { home: tempHome() })).toBe(0)
    out.restore()
    expect(calls).toEqual([["/Query", "/TN", SCHTASKS_TASK_NAME]])
    expect(out.chunks.join("")).toContain("already absent")
  })

  it("recognizes an absent task in English, French and OEM-mojibake, whatever the display language", async () => {
    const messages = [
      "ERROR: The system cannot find the file specified.\n",
      "ERREUR : Le système ne peut pas trouver le fichier spécifié.\n",
      // The same French message in the OEM code page, decoded as UTF-8.
      "ERREUR: Le syst?me ne peut pas trouver le fichier sp?cifi?.\n",
    ]
    for (const stderr of messages) {
      const calls: string[][] = []
      const fake: SchtasksFn = async args => {
        calls.push(args)
        return { code: 1, stdout: "", stderr }
      }
      const out = captureStdout()
      expect(await runWinUninstall(fake, { home: tempHome() })).toBe(0)
      out.restore()
      expect(calls.map(c => c[0])).toEqual(["/Query"])
      expect(out.chunks.join("")).toContain("already absent")
    }
  })

  it("an access-denied /Query is a surfaced error, never a silent success and never deletes blindly", async () => {
    const calls: string[][] = []
    const fake: SchtasksFn = async args => {
      calls.push(args)
      return { code: 1, stdout: "", stderr: "ERROR: Access is denied.\n" }
    }
    const out = captureStdout()
    const err = captureStderr()
    expect(await runWinUninstall(fake, { home: tempHome() })).toBe(1)
    out.restore()
    err.restore()
    expect(calls).toEqual([["/Query", "/TN", SCHTASKS_TASK_NAME]])
    expect(err.chunks.join("")).toContain("cannot query scheduled task")
    expect(err.chunks.join("")).toContain("Access is denied")
  })

  it("uninstall still fails when /Delete fails but /Query confirms the task exists", async () => {
    const fake: SchtasksFn = async args => {
      if (args[0] === "/Query") return { code: 0, stdout: "TaskName: agentproto-daemon\n", stderr: "" }
      return { code: 1, stdout: "", stderr: "denied" }
    }
    const err = captureStderr()
    expect(await runWinUninstall(fake, { home: tempHome() })).toBe(1)
    err.restore()
    expect(err.chunks.join("")).toContain("schtasks delete failed")
  })

  it("start runs the task once and reports health", async () => {
    const calls: string[][] = []
    const fake: SchtasksFn = async args => {
      calls.push(args)
      return { code: 0, stdout: "", stderr: "" }
    }
    const out = captureStdout()
    const code = await runWinStart(fake, async () => ({
      url: "http://127.0.0.1:18790",
      version: "0.31.0",
      pid: 1234,
    }), 1, async () => null, { home: tempHome() })
    out.restore()
    expect(code).toBe(0)
    expect(calls).toEqual([["/Run", "/TN", SCHTASKS_TASK_NAME]])
    expect(out.chunks.join("")).toContain("started")
  })

  it("start and restart run the PATH sync in schtasks mode, before /Run", async () => {
    const calls: string[][] = []
    const fake: SchtasksFn = async args => {
      calls.push(args)
      return { code: 0, stdout: "", stderr: "" }
    }
    const synced: string[] = []
    const syncPath = async (home: string) => {
      synced.push(home)
      return true
    }
    let out = captureStdout()
    await runWinStart(fake, async () => null, 1, async () => null, { home: tempHome() }, syncPath)
    out.restore()
    expect(synced).toHaveLength(1)
    expect(calls).toEqual([["/Run", "/TN", SCHTASKS_TASK_NAME]])

    calls.length = 0
    out = captureStdout()
    await runWinRestart(fake, async () => null, 1, async () => null, { home: tempHome() }, syncPath)
    out.restore()
    expect(synced).toHaveLength(2)
    expect(calls.map(c => c[0])).toEqual(["/End", "/Run"])
  })

  it("restart = End + Run", async () => {
    const calls: string[][] = []
    const fake: SchtasksFn = async args => {
      calls.push(args)
      return { code: 0, stdout: "", stderr: "" }
    }
    await runWinRestart(fake, async () => null, 1, async () => null, { home: tempHome() })
    expect(calls).toEqual([
      ["/End", "/TN", SCHTASKS_TASK_NAME],
      ["/Run", "/TN", SCHTASKS_TASK_NAME],
    ])
  })

  it("stop ends the task, failing when /End does", async () => {
    const fake: SchtasksFn = async () => ({ code: 0, stdout: "", stderr: "" })
    // Explicit dead-port health stubs: the default deps would probe a REAL
    // daemon port, and these tests must stay hermetic.
    expect(await runWinStop(fake, { home: tempHome(), health: async () => null })).toBe(0)
    expect(await runWinStop(
      async () => ({ code: 1, stdout: "", stderr: "not yet running" }),
      { home: tempHome(), health: async () => null },
    )).toBe(1)
  })

  it("stop with a dead port right after /End writes 'task ended' and never kills (healthy release)", async () => {
    const fake: SchtasksFn = async () => ({ code: 0, stdout: "", stderr: "" })
    const out = captureStdout()
    const code = await runWinStop(fake, {
      home: tempHome(),
      health: async () => null,
      killTree: async (pid: number) => {
        throw new Error("never called: " + pid)
      },
      readDaemonPid: async () => {
        throw new Error("never called")
      },
      releaseDelayMs: 0,
    })
    out.restore()
    expect(code).toBe(0)
    expect(out.chunks.join("")).toContain("task ended")
  })

  it("a port STILL answering after /End kills the recorded pid tree and confirms the release (WIN11 field test 2026-09-30: the node child kept listening, so a later `start` reused a zombie daemon)", async () => {
    const fake: SchtasksFn = async () => ({ code: 0, stdout: "", stderr: "" })
    const killed: number[] = []
    let probes = 0
    const out = captureStdout()
    const code = await runWinStop(fake, {
      home: tempHome(),
      health: async () => {
        probes++
        // First probe: still alive (with the pid). Post-kill probes: dead.
        return probes === 1 ? { url: "http://127.0.0.1:18790", pid: 4242 } : null
      },
      killTree: async (pid: number) => {
        killed.push(pid)
        return 0
      },
      readDaemonPid: async () => {
        throw new Error("should not need fallback: /health exposes the pid")
      },
      releaseDelayMs: 0,
    })
    out.restore()
    expect(code).toBe(0)
    expect(killed).toEqual([4242])
    expect(out.chunks.join("")).toContain("port released")
  })

  it("when /health carries no pid the recorded runtime.json pid is used as the fallback", async () => {
    const fake: SchtasksFn = async () => ({ code: 0, stdout: "", stderr: "" })
    const killed: number[] = []
    let probes = 0
    captureStdout()
    const code = await runWinStop(fake, {
      home: tempHome(),
      health: async () => {
        probes++
        return probes === 1 ? { url: "http://127.0.0.1:18790" } : null
      },
      killTree: async (pid: number) => {
        killed.push(pid)
        return 0
      },
      readDaemonPid: async () => 1987,
      releaseDelayMs: 0,
    })
    expect(code).toBe(0)
    expect(killed).toEqual([1987])
  })

  it("an unkillable port (pid tree killed but still answering after 3 re-probes) is surfaced, not lied about", async () => {
    const fake: SchtasksFn = async () => ({ code: 0, stdout: "", stderr: "" })
    const killed: number[] = []
    const errChunks: string[] = []
    const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
      errChunks.push(String(chunk))
      return true
    })
    try {
      const code = await runWinStop(fake, {
        home: tempHome(),
        health: async () => ({ url: "http://127.0.0.1:18790", pid: 123 }),
        killTree: async (pid: number) => {
          killed.push(pid)
          return 0
        },
        readDaemonPid: async () => null,
        releaseDelayMs: 0,
      })
      expect(code).toBe(0)
      expect(killed).toEqual([123])
      expect(errChunks.join("")).toContain("port still answering")
    } finally {
      spy.mockRestore()
    }
  })

  it("start surfaces the schtasks failure code", async () => {
    const code = await runWinStart(
      async () => ({ code: 1, stdout: "", stderr: "ERROR: not found" }),
      async () => null,
      1,
      async () => "RemoteSigned",
      { home: tempHome() },
    )
    expect(code).toBe(1)
  })

  it("start cites `agentproto.cmd daemon install` when the PowerShell policy blocks the .ps1 shim", async () => {
    const err = captureStderr()
    const code = await runWinStart(
      async () => ({ code: 1, stdout: "", stderr: "sp?cifi?\n" }),
      async () => null,
      1,
      async () => "Restricted",
      { home: tempHome() },
    )
    err.restore()
    expect(code).toBe(1)
    const text = err.chunks.join("")
    expect(text).toContain("agentproto.cmd daemon install")
    // Never echo the OEM-codepage schtasks text back as mojibake.
    expect(text).not.toContain("sp?cifi?")
  })

  it("start keeps the plain command when the policy allows scripts", async () => {
    const err = captureStderr()
    await runWinStart(
      async () => ({ code: 1, stdout: "", stderr: "" }),
      async () => null,
      1,
      async () => "RemoteSigned",
      { home: tempHome() },
    )
    err.restore()
    expect(err.chunks.join("")).toContain("Run `agentproto daemon install` first.")
  })

  it("restart cites the .cmd shim under a blocking policy too", async () => {
    const err = captureStderr()
    const code = await runWinRestart(
      async args => (args[0] === "/Run" ? { code: 1, stdout: "", stderr: "" } : { code: 0, stdout: "", stderr: "" }),
      async () => null,
      1,
      async () => "AllSigned",
      { home: tempHome() },
    )
    err.restore()
    expect(code).toBe(1)
    expect(err.chunks.join("")).toContain("agentproto.cmd daemon install")
  })

  it("restart migrates an old .cmd scheduled task to the hidden supervisor and leaves one launcher", async () => {
    const home = tempHome()
    try {
      const appData = join(home, "AppData", "Roaming")
      const launcherPath = schtasksTaskScriptPath(home)
      mkdirSync(dirname(launcherPath), { recursive: true })
      writeFileSync(
        launcherPath,
        renderWinDaemonScript(["node", "cli.mjs", "serve"], join(home, ".agentproto", "daemon.log")),
        "utf8",
      )
      const calls: string[][] = []
      const oldXml = `<Task><Actions><Exec><Command>${launcherPath}</Command></Exec></Actions></Task>`
      const fake: SchtasksFn = async args => {
        calls.push(args)
        if (args[0] === "/Query") return { code: 0, stdout: oldXml, stderr: "" }
        return { code: 0, stdout: "", stderr: "" }
      }
      const out = captureStdout()
      const code = await runWinRestart(
        fake,
        async () => null,
        1,
        async () => null,
        { home, appData, releaseDelayMs: 0 },
        async () => false,
      )
      out.restore()

      expect(code).toBe(0)
      expect(calls.map(c => c[0])).toEqual(["/End", "/Query", "/Create", "/Run"])
      const create = calls.find(c => c[0] === "/Create")
      expect(create).toContain("/SC")
      expect(create?.[create.indexOf("/SC") + 1]).toBe("ONLOGON")
      expect(create?.[create.indexOf("/TR") + 1]).toBe(renderSchtasksTr(winSupervisorScriptPath(home)))
      expect(isCurrentWinSupervisorScript(readFileSync(winSupervisorScriptPath(home), "utf16le"))).toBe(true)
      expect(existsSync(winStartupScriptPath(home, appData))).toBe(false)
      expect(existsSync(winLegacyStartupScriptPath(home, appData))).toBe(false)
      expect(existsSync(winStopMarkerPath(home))).toBe(false)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it("start also migrates an old .cmd scheduled task when the task XML still names it", async () => {
    const home = tempHome()
    try {
      const launcherPath = schtasksTaskScriptPath(home)
      mkdirSync(dirname(launcherPath), { recursive: true })
      writeFileSync(launcherPath, renderWinDaemonScript(["node", "cli.mjs", "serve"], "log"), "utf8")
      const calls: string[][] = []
      const fake: SchtasksFn = async args => {
        calls.push(args)
        if (args[0] === "/Query") {
          return { code: 0, stdout: `<Task><Command>${launcherPath}</Command></Task>`, stderr: "" }
        }
        return { code: 0, stdout: "", stderr: "" }
      }
      const out = captureStdout()
      const code = await runWinStart(
        fake,
        async () => null,
        1,
        async () => null,
        { home },
        async () => false,
      )
      out.restore()
      expect(code).toBe(0)
      expect(calls.map(c => c[0])).toEqual(["/Query", "/Create", "/Run"])
      expect(isCurrentWinSupervisorScript(readFileSync(winSupervisorScriptPath(home), "utf16le"))).toBe(true)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it("stop writes the stop marker before /End even when /health is unreachable or /End fails; start clears it", async () => {
    const home = tempHome()
    try {
      const out = captureStdout()
      const err = captureStderr()
      const failed = await runWinStop(
        async () => ({ code: 1, stdout: "", stderr: "not registered" }),
        { home, health: async () => null },
      )
      out.restore()
      err.restore()
      expect(failed).toBe(1)
      expect(existsSync(winStopMarkerPath(home))).toBe(true)

      const err2 = captureStderr()
      const startCode = await runWinStart(
        async () => ({ code: 1, stdout: "", stderr: "" }),
        async () => null,
        1,
        async () => null,
        { home },
        async () => false,
      )
      err2.restore()
      expect(startCode).toBe(1)
      expect(existsSync(winStopMarkerPath(home))).toBe(false)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})

/**
 * A managed enterprise account can be denied `schtasks /Create` by group
 * policy even though a per-user ONLOGON task normally needs no admin. The
 * fallback must register a no-admin auto-start (a launcher in the user's
 * Startup folder), start the daemon right away, and make every later verb
 * recognise the mode. Every OS primitive is injected: no real schtasks,
 * registry, Startup folder or network is touched.
 */
describe("Windows Startup-folder fallback (schtasks refused)", () => {
  function installStartupMarker(home: string, appData: string): string {
    const launcherPath = schtasksTaskScriptPath(home)
    mkdirSync(dirname(launcherPath), { recursive: true })
    writeFileSync(
      launcherPath,
      renderWinDaemonScript(["node", "cli.mjs", "serve"], join(home, ".agentproto", "daemon.log")),
      "utf8",
    )
    const startupPath = winStartupScriptPath(home, appData)
    mkdirSync(dirname(startupPath), { recursive: true })
    writeFileSync(startupPath, "\ufeff" + renderWinStartupShim(launcherPath), "utf16le")
    return startupPath
  }

  it("install falls back on ANY non-zero /Create: writes the Startup shim, starts the daemon now, and never calls /Run", async () => {
    const home = tempHome()
    try {
      const appData = join(home, "AppData", "Roaming")
      const legacy = winLegacyStartupScriptPath(home, appData)
      mkdirSync(dirname(legacy), { recursive: true })
      writeFileSync(legacy, "@echo off")
      expect(await detectWinDaemonMode(home, appData)).toBe("startup-fallback")
      const calls: string[][] = []
      const fake: SchtasksFn = async args => {
        calls.push(args)
        return { code: 1, stdout: "", stderr: "ERROR: Access is denied.\n" }
      }
      const spawned: string[] = []
      const out = captureStdout()
      const err = captureStderr()
      const code = await runWinInstall([], fake, home, {
        appData,
        probeAttempts: 1,
        health: async () => null,
        spawnSupervisor: async scriptPath => {
          spawned.push(scriptPath)
          return 4242
        },
      })
      out.restore()
      err.restore()

      expect(code).toBe(0)
      // Only /Create ran; the fallback never retries the scheduled task.
      expect(calls).toHaveLength(1)
      expect(calls[0]?.[0]).toBe("/Create")

      // The launcher is still written (it carries argv + redirection) and a
      // Startup-folder shim calls it at logon.
      expect(existsSync(schtasksTaskScriptPath(home))).toBe(true)
      const startupPath = winStartupScriptPath(home, appData)
      expect(existsSync(startupPath)).toBe(true)
      expect(existsSync(legacy)).toBe(false)
      expect(existsSync(winSupervisorScriptPath(home))).toBe(true)
      expect(existsSync(winStopMarkerPath(home))).toBe(false)
      const startupBody = readFileSync(startupPath, "utf16le")
      expect(startupBody).toBe("\ufeff" + renderWinSupervisorForHome(home, schtasksTaskScriptPath(home)))
      expect(isCurrentWinSupervisorScript(startupBody)).toBe(true)

      // install leaves a daemon running NOW via the same hidden supervisor,
      // not only at the next logon.
      expect(spawned).toEqual([startupPath])

      const text = out.chunks.join("") + err.chunks.join("")
      expect(text).toContain("schtasks create failed")
      expect(text.toLowerCase()).toContain("startup")
      expect(text.toLowerCase()).toContain("no admin")
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it("detectWinDaemonMode selects startup-fallback only when the Startup shim is present", async () => {
    const home = tempHome()
    try {
      const appData = join(home, "AppData", "Roaming")
      expect(await detectWinDaemonMode(home, appData)).toBe("schtasks")
      installStartupMarker(home, appData)
      expect(await detectWinDaemonMode(home, appData)).toBe("startup-fallback")
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it("start in fallback mode launches the hidden supervisor, clears a stop marker, and never calls schtasks", async () => {
    const home = tempHome()
    try {
      const appData = join(home, "AppData", "Roaming")
      const startupPath = installStartupMarker(home, appData)
      mkdirSync(dirname(winStopMarkerPath(home)), { recursive: true })
      writeFileSync(winStopMarkerPath(home), "stopped")
      let schtasksCalls = 0
      const fake: SchtasksFn = async () => {
        schtasksCalls++
        return { code: 0, stdout: "", stderr: "" }
      }
      const spawned: string[] = []
      let probes = 0
      const out = captureStdout()
      const code = await runWinStart(fake, async () => null, 1, async () => null, {
        home,
        appData,
        probeAttempts: 1,
        health: async () => {
          probes++
          return probes === 1
            ? null
            : { url: "http://127.0.0.1:18790", version: "1.0.0", pid: 4242 }
        },
        spawnSupervisor: async scriptPath => {
          spawned.push(scriptPath)
          return 4242
        },
      })
      out.restore()

      expect(code).toBe(0)
      expect(schtasksCalls).toBe(0)
      expect(spawned).toEqual([startupPath])
      expect(existsSync(winStopMarkerPath(home))).toBe(false)
      expect(out.chunks.join("")).toContain("hidden supervisor")
      expect(out.chunks.join("")).toContain("started")
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it("start/restart in fallback mode still run the PATH sync", async () => {
    const home = tempHome()
    try {
      const appData = join(home, "AppData", "Roaming")
      installStartupMarker(home, appData)
      const synced: string[] = []
      const syncPath = async (h: string) => {
        synced.push(h)
        return true
      }
      let out = captureStdout()
      await runWinStart(
        async () => ({ code: 0, stdout: "", stderr: "" }),
        async () => null,
        1,
        async () => null,
        { home, appData, spawnSupervisor: async () => 1234 },
        syncPath,
      )
      out.restore()
      expect(synced).toEqual([home])

      out = captureStdout()
      await runWinRestart(
        async () => ({ code: 0, stdout: "", stderr: "" }),
        async () => null,
        1,
        async () => null,
        {
          home,
          appData,
          releaseDelayMs: 0,
          health: async () => null,
          killTree: async () => 0,
          spawnSupervisor: async () => 1235,
        },
        syncPath,
      )
      out.restore()
      expect(synced).toEqual([home, home])
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it("stop in fallback mode kills the daemon tree and never ends a scheduled task", async () => {
    const home = tempHome()
    try {
      const appData = join(home, "AppData", "Roaming")
      installStartupMarker(home, appData)
      let schtasksCalls = 0
      const fake: SchtasksFn = async () => {
        schtasksCalls++
        return { code: 0, stdout: "", stderr: "" }
      }
      const killed: number[] = []
      let probes = 0
      const out = captureStdout()
      const code = await runWinStop(fake, {
        home,
        appData,
        releaseDelayMs: 0,
        health: async () => {
          probes++
          return probes === 1 ? { url: "http://127.0.0.1:18790", pid: 4242 } : null
        },
        killTree: async pid => {
          killed.push(pid)
          return 0
        },
      })
      out.restore()

      expect(code).toBe(0)
      expect(schtasksCalls).toBe(0)
      expect(killed).toEqual([4242])
      expect(existsSync(winStopMarkerPath(home))).toBe(true)
      expect(out.chunks.join("")).toContain("startup fallback")
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it("uninstall in fallback mode removes the Startup shim, stops the daemon, and leaves schtasks alone", async () => {
    const home = tempHome()
    try {
      const appData = join(home, "AppData", "Roaming")
      const startupPath = installStartupMarker(home, appData)
      let schtasksCalls = 0
      const fake: SchtasksFn = async () => {
        schtasksCalls++
        return { code: 0, stdout: "", stderr: "" }
      }
      const killed: number[] = []
      let live = true
      const out = captureStdout()
      const code = await runWinUninstall(fake, {
        home,
        appData,
        releaseDelayMs: 0,
        health: async () =>
          live ? { url: "http://127.0.0.1:18790", pid: 4242 } : null,
        killTree: async pid => {
          killed.push(pid)
          live = false
          return 0
        },
      })
      out.restore()

      expect(code).toBe(0)
      expect(schtasksCalls).toBe(0)
      expect(killed).toEqual([4242])
      expect(existsSync(startupPath)).toBe(false)
      expect(existsSync(schtasksTaskScriptPath(home))).toBe(false)
      expect(existsSync(winSupervisorScriptPath(home))).toBe(false)
      expect(out.chunks.join("")).toContain("removed")
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it("restart in fallback mode stops via the marker, migrates an old simple Startup shim and legacy .cmd, then relaunches the hidden supervisor", async () => {
    const home = tempHome()
    try {
      const appData = join(home, "AppData", "Roaming")
      const legacy = winLegacyStartupScriptPath(home, appData)
      const startup = winStartupScriptPath(home, appData)
      mkdirSync(dirname(legacy), { recursive: true })
      writeFileSync(
        legacy,
        renderWinDaemonScript(["node", "cli.mjs", "serve"], join(home, ".agentproto", "daemon.log")),
        "utf8",
      )
      writeFileSync(
        startup,
        "Set shell = CreateObject(\"WScript.Shell\")\r\nshell.Run Chr(34) & \"old.cmd\" & Chr(34), 0, False\r\n",
        "utf8",
      )
      const scheduled: string[][] = []
      const fake: SchtasksFn = async args => {
        scheduled.push(args)
        return { code: 0, stdout: "", stderr: "" }
      }
      let live = true
      const killed: number[] = []
      const spawned: string[] = []
      const out = captureStdout()
      const code = await runWinRestart(
        fake,
        async () => (live ? { url: "http://127.0.0.1:18790", pid: 555 } : null),
        1,
        async () => null,
        {
          home,
          appData,
          releaseDelayMs: 0,
          health: async () => (live ? { url: "http://127.0.0.1:18790", pid: 555 } : null),
          killTree: async pid => {
            killed.push(pid)
            live = false
            return 0
          },
          spawnSupervisor: async scriptPath => {
            spawned.push(scriptPath)
            return 777
          },
        },
        async () => false,
      )
      out.restore()

      expect(code).toBe(0)
      expect(scheduled).toEqual([])
      expect(killed).toEqual([555])
      expect(spawned).toEqual([startup])
      expect(existsSync(legacy)).toBe(false)
      expect(existsSync(schtasksTaskScriptPath(home))).toBe(true)
      expect(isCurrentWinSupervisorScript(readFileSync(startup, "utf16le"))).toBe(true)
      expect(isCurrentWinSupervisorScript(readFileSync(winSupervisorScriptPath(home), "utf16le"))).toBe(true)
      expect(existsSync(winStopMarkerPath(home))).toBe(false)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it("status names the fallback instead of pretending a scheduled task is registered", async () => {
    const home = tempHome()
    try {
      const appData = join(home, "AppData", "Roaming")
      installStartupMarker(home, appData)
      let schtasksCalls = 0
      const fake: SchtasksFn = async () => {
        schtasksCalls++
        return { code: 0, stdout: "", stderr: "" }
      }
      const out = captureStdout()
      const code = await runWinStatus(fake, {
        home,
        appData,
        probeHealth: async () => ({ health: "ok", release: null, pid: 4242 }),
      })
      out.restore()

      expect(code).toBe(0)
      expect(schtasksCalls).toBe(0)
      const text = out.chunks.join("")
      expect(text).toContain("startup fallback")
      expect(text).toContain("not a scheduled task")
      expect(text).toContain("running (pid 4242)")
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})
