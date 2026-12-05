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

  it("renders the systemd unit body", () => {
    const unit = linux.renderSystemdUnit({
      fullArgv: ["/usr/bin/node", "/opt/my cli/cli.mjs", "serve", "--port", "18790"],
      logPath: "/home/u/.agentproto/daemon.log",
      path: "/usr/local/bin:/usr/bin",
      home: "/home/u",
    })
    const lines = unit.split("\n")
    expect(lines[0]).toBe("[Unit]")
    expect(lines).toContain("Description=agentproto daemon")
    expect(lines).toContain("Type=simple")
    expect(lines).toContain("WorkingDirectory=/home/u")
    expect(lines).toContain("Environment=PATH=/usr/local/bin:/usr/bin")
    expect(lines).toContain("Environment=HOME=/home/u")
    expect(lines).toContain('ExecStart=/usr/bin/node "/opt/my cli/cli.mjs" serve --port 18790')
    expect(lines).toContain("Restart=on-failure")
    expect(lines).toContain("RestartSec=2")
    expect(lines).toContain("StandardOutput=append:/home/u/.agentproto/daemon.log")
    expect(lines).toContain("StandardError=append:/home/u/.agentproto/daemon.log")
    expect(lines).toContain("WantedBy=default.target")
    expect(unit.endsWith("WantedBy=default.target\n")).toBe(true)
    expect(linux.extractUnitPathValue(unit)).toBe("/usr/local/bin:/usr/bin")
  })

  it("quotes a PATH with spaces and honours workingDir", () => {
    const unit = linux.renderSystemdUnit({
      fullArgv: ["node", "cli.mjs", "serve"],
      logPath: "log",
      path: "/a b:/c",
      home: "/home/u",
      workingDir: "/work",
    })
    expect(unit).toContain('Environment="PATH=/a b:/c"\n')
    expect(unit).toContain("WorkingDirectory=/work\n")
    expect(linux.extractUnitPathValue(unit)).toBe("/a b:/c")
  })

  it("systemdQuote escapes backslashes and quotes, and empties to \"\"", () => {
    expect(linux.systemdQuote("")).toBe('""')
    expect(linux.systemdQuote("a\\b")).toBe('"a\\\\b"')
    expect(linux.systemdQuote('say "hi"')).toBe('"say \\"hi\\""')
  })

  it("derives paths under the given home", () => {
    expect(linux.systemdUnitPath("/home/u")).toBe("/home/u/.config/systemd/user/agentproto.service")
    expect(linux.linuxPidfilePath("/home/u")).toBe("/home/u/.agentproto/agentproto-daemon.pid")
  })

  it("detectLinuxDaemonMode: systemd only on a clean show-environment", async () => {
    const calls: string[][] = []
    const ok: linux.LinuxExecFn = async (cmd, args) => {
      calls.push([cmd, ...args])
      return { code: 0, stdout: "", stderr: "" }
    }
    expect(await linux.detectLinuxDaemonMode(ok)).toBe("systemd")
    expect(calls).toEqual([["systemctl", "--user", "show-environment"]])
    expect(await linux.detectLinuxDaemonMode(async () => ({ code: 1, stdout: "", stderr: "Failed to connect to bus" }))).toBe("pidfile")
    expect(await linux.detectLinuxDaemonMode(async () => {
      throw new Error("boom")
    })).toBe("pidfile")
  })

  it("detectSystemdLinger reads Linger=yes|no, null when unknown", async () => {
    const out = (stdout: string, code = 0): linux.LinuxExecFn => async () => ({ code, stdout, stderr: "" })
    expect(await linux.detectSystemdLinger(out("Linger=yes\n"), "u")).toBe(true)
    expect(await linux.detectSystemdLinger(out("Linger=no\n"), "u")).toBe(false)
    expect(await linux.detectSystemdLinger(out("", 1), "u")).toBeNull()
    expect(await linux.detectSystemdLinger(out("Other=1\n"), "u")).toBeNull()
    expect(await linux.detectSystemdLinger(out("Linger=yes\n"), "")).toBeNull()
  })
})
