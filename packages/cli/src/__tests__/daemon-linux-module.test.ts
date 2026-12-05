/**
 * The Linux branch of `agentproto daemon` lives in `commands/daemon/linux.ts`;
 * `commands/daemon.ts` re-exports its public names. These checks pin that the
 * module can be imported on its own and that both import paths resolve to the
 * same functions (behavior is covered by `daemon-linux.test.ts`).
 */
import { describe, it, expect } from "vitest"
import * as linux from "../commands/daemon/linux.js"
import * as daemon from "../commands/daemon.js"

describe("commands/daemon/linux.ts", () => {
  it("is re-exported unchanged from commands/daemon.ts", () => {
    expect(daemon.SYSTEMD_UNIT_NAME).toBe(linux.SYSTEMD_UNIT_NAME)
    expect(daemon.systemdUnitPath).toBe(linux.systemdUnitPath)
    expect(daemon.linuxPidfilePath).toBe(linux.linuxPidfilePath)
    expect(daemon.systemdQuote).toBe(linux.systemdQuote)
    expect(daemon.renderSystemdUnit).toBe(linux.renderSystemdUnit)
    expect(daemon.extractUnitPathValue).toBe(linux.extractUnitPathValue)
    expect(daemon.detectLinuxDaemonMode).toBe(linux.detectLinuxDaemonMode)
    expect(daemon.detectSystemdLinger).toBe(linux.detectSystemdLinger)
    expect(daemon.renderLingerNote).toBe(linux.renderLingerNote)
    expect(daemon.refreshUnitPathIfNeeded).toBe(linux.refreshUnitPathIfNeeded)
    expect(daemon.runLinuxInstall).toBe(linux.runLinuxInstall)
    expect(daemon.runLinuxUninstall).toBe(linux.runLinuxUninstall)
    expect(daemon.runLinuxStart).toBe(linux.runLinuxStart)
    expect(daemon.runLinuxRestart).toBe(linux.runLinuxRestart)
    expect(daemon.runLinuxStop).toBe(linux.runLinuxStop)
    expect(daemon.runLinuxStatus).toBe(linux.runLinuxStatus)
  })

  it("keeps the pure helpers' output", () => {
    expect(linux.SYSTEMD_UNIT_NAME).toBe("agentproto.service")
    expect(linux.systemdQuote("serve")).toBe("serve")
    expect(linux.systemdQuote("/opt/My Tools/node")).toBe('"/opt/My Tools/node"')
    expect(linux.systemdQuote("100%")).toBe('"100%%"')
    expect(linux.extractUnitPathValue("[Unit]\nDescription=x\n")).toBeNull()
    expect(linux.renderLingerNote(true)).toBe("")
    expect(linux.renderLingerNote(false)).toContain("loginctl enable-linger")
  })
})
