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
    expect(daemon.winStartupDir).toBe(windows.winStartupDir)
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
    expect(windows.renderSchtasksTr("C:\\Users\\u\\.agentproto\\agentproto-daemon.cmd")).toBe(
      '"C:\\Users\\u\\.agentproto\\agentproto-daemon.cmd"',
    )
  })
})
