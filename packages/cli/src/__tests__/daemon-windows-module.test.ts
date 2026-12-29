/**
 * The Windows branch of `agentproto daemon` lives in
 * `commands/daemon/windows.ts`; `commands/daemon.ts` re-exports its public
 * names. These checks pin that the module can be imported on its own and
 * that both import paths resolve to the same functions (behavior is covered
 * by `daemon-windows.test.ts`).
 */
import { describe, it, expect } from "vitest"
import * as windows from "../commands/daemon/windows.js"
import * as daemon from "../commands/daemon.js"

describe("commands/daemon/windows.ts", () => {
  it("is re-exported unchanged from commands/daemon.ts", () => {
    expect(daemon.SCHTASKS_TASK_NAME).toBe(windows.SCHTASKS_TASK_NAME)
    expect(daemon.WIN_EXECUTION_POLICY_PROBE).toBe(windows.WIN_EXECUTION_POLICY_PROBE)
    expect(daemon.schtasksTaskScriptPath).toBe(windows.schtasksTaskScriptPath)
    expect(daemon.winSupervisorScriptPath).toBe(windows.winSupervisorScriptPath)
    expect(daemon.winStopMarkerPath).toBe(windows.winStopMarkerPath)
    expect(daemon.renderWinSupervisorScript).toBe(windows.renderWinSupervisorScript)
    expect(daemon.renderWinSupervisorForHome).toBe(windows.renderWinSupervisorForHome)
    expect(daemon.isCurrentWinSupervisorScript).toBe(windows.isCurrentWinSupervisorScript)
    expect(daemon.winTaskDefinitionUsesSupervisor).toBe(windows.winTaskDefinitionUsesSupervisor)
    expect(daemon.winStartupDir).toBe(windows.winStartupDir)
    expect(daemon.winLegacyStartupScriptPath).toBe(windows.winLegacyStartupScriptPath)
    expect(daemon.winStartupScriptPath).toBe(windows.winStartupScriptPath)
    expect(daemon.renderWinStartupShim).toBe(windows.renderWinStartupShim)
    expect(daemon.detectWinDaemonMode).toBe(windows.detectWinDaemonMode)
    expect(daemon.renderSchtasksTr).toBe(windows.renderSchtasksTr)
    expect(daemon.renderWinDaemonScript).toBe(windows.renderWinDaemonScript)
    expect(daemon.winExecutionPolicyBlocksScripts).toBe(windows.winExecutionPolicyBlocksScripts)
    expect(daemon.winDaemonShimCommand).toBe(windows.winDaemonShimCommand)
    expect(daemon.winDaemonInstallCommand).toBe(windows.winDaemonInstallCommand)
    expect(daemon.readWinExecutionPolicy).toBe(windows.readWinExecutionPolicy)
    expect(daemon.winSchtasksTaskAbsent).toBe(windows.winSchtasksTaskAbsent)
    expect(daemon.runWinInstall).toBe(windows.runWinInstall)
    expect(daemon.runWinUninstall).toBe(windows.runWinUninstall)
    expect(daemon.runWinStart).toBe(windows.runWinStart)
    expect(daemon.runWinRestart).toBe(windows.runWinRestart)
    expect(daemon.runWinStop).toBe(windows.runWinStop)
    expect(daemon.runWinStatus).toBe(windows.runWinStatus)
  })

  it("keeps the pure helpers' output", () => {
    expect(windows.SCHTASKS_TASK_NAME).toBe("agentproto-daemon")
    expect(windows.renderSchtasksTr("C:\\Users\\u\\.agentproto\\agentproto-daemon.vbs")).toBe(
      'wscript.exe //B //Nologo "C:\\Users\\u\\.agentproto\\agentproto-daemon.vbs"',
    )
  })

  it("renders the launcher .cmd with chcp, cd and merged redirection", () => {
    expect(
      windows.renderWinDaemonScript(["C:\\node.exe", "C:\\my cli\\cli.mjs", "serve"], "C:\\u\\daemon.log"),
    ).toBe(
      '@echo off\nchcp 65001 > nul\ncd /d "%USERPROFILE%"\n' +
        'C:\\node.exe "C:\\my cli\\cli.mjs" serve >> "C:\\u\\daemon.log" 2>&1\n',
    )
    expect(windows.renderWinDaemonScript(["a\"b"], "log", "C:\\work dir")).toBe(
      '@echo off\nchcp 65001 > nul\ncd /d "C:\\work dir"\n"a""b" >> "log" 2>&1\n',
    )
  })

  it("renders the hidden supervisor Startup shim and the /TR payload", () => {
    const shim = windows.renderWinStartupShim("C:\\u\\launcher.cmd")
    expect(shim).toContain(windows.WIN_SUPERVISOR_VERSION_MARKER)
    expect(shim).toContain('launcher = "C:\\u\\launcher.cmd"')
    expect(shim).toContain("shell.Run(launchCommand, 0, True)")
    expect(shim).toContain("restartDelayMs = 2000")
    expect(shim).toContain("If fso.FileExists(stopMarker) Then WScript.Quit 0")
    expect(windows.isCurrentWinSupervisorScript(shim)).toBe(true)
    expect(windows.renderWinStartupShim('a"b')).toContain('launcher = "a""b"')
    expect(windows.renderSchtasksTr('a"b')).toBe('wscript.exe //B //Nologo "a\\"b"')
  })

  it("derives the launcher and Startup paths", () => {
    expect(windows.schtasksTaskScriptPath("/h")).toMatch(/[\\/]\.agentproto[\\/]agentproto-daemon\.cmd$/)
    expect(windows.winSupervisorScriptPath("/h")).toMatch(/[\\/]\.agentproto[\\/]agentproto-daemon\.vbs$/)
    expect(windows.winStopMarkerPath("/h")).toMatch(/[\\/]\.agentproto[\\/]agentproto-daemon\.stopped$/)
    expect(windows.winStartupScriptPath("/h", "/roam")).toMatch(
      /^[\\/]roam[\\/]Microsoft[\\/]Windows[\\/]Start Menu[\\/]Programs[\\/]Startup[\\/]agentproto-daemon\.vbs$/,
    )
  })

  it("execution-policy helpers switch to the .cmd shim only when scripts are blocked", () => {
    expect(windows.winExecutionPolicyBlocksScripts(" Restricted\r\n")).toBe(true)
    expect(windows.winExecutionPolicyBlocksScripts("AllSigned")).toBe(true)
    expect(windows.winExecutionPolicyBlocksScripts("RemoteSigned")).toBe(false)
    expect(windows.winExecutionPolicyBlocksScripts(null)).toBe(false)
    expect(windows.winDaemonInstallCommand("Restricted")).toBe("agentproto.cmd daemon install")
    expect(windows.winDaemonInstallCommand("Bypass")).toBe("agentproto daemon install")
    expect(windows.winDaemonShimCommand("agentproto.cmd daemon start", "Restricted")).toBe("agentproto.cmd daemon start")
    expect(windows.winDaemonShimCommand("agentprotox start", "Restricted")).toBe("agentprotox start")
  })

  it("winSchtasksTaskAbsent recognises 'not found' only, in English and French", () => {
    const r = (code: number, stderr: string) => ({ code, stdout: "", stderr })
    expect(windows.winSchtasksTaskAbsent(r(0, "cannot find the file specified"))).toBe(false)
    expect(windows.winSchtasksTaskAbsent(r(1, "ERROR: The system cannot find the file specified."))).toBe(true)
    expect(windows.winSchtasksTaskAbsent(r(1, "ERREUR : Le système ne peut pas trouver le fichier spécifié."))).toBe(true)
    expect(windows.winSchtasksTaskAbsent(r(1, "ERROR: Access is denied."))).toBe(false)
  })
})
