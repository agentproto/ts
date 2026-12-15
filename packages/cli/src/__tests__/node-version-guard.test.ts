import { describe, it, expect } from "vitest"
import {
  findKnownBadNodeVersion,
  guardDaemonNode,
  readNodeVersion,
  guardInstalledServiceNode,
  extractPlistNodeBinary,
  extractUnitExecBinary,
  formatKnownBadNodeMessage,
  NODE_GUARD_OVERRIDE_ENV,
  KNOWN_BAD_NODE_FIX,
} from "../node-version-guard.js"
import {
  refreshPlistPathIfNeeded,
  refreshUnitPathIfNeeded,
  renderPlist,
  renderSystemdUnit,
  runLinuxInstall,
  runLinuxStart,
  runStart,
} from "../commands/daemon.js"
import { preflightStep } from "../onboarding/steps/preflight.js"
import { createFakeContext } from "../onboarding/__fixtures__/fake-context.js"

const BAD = "24.21.0"
const GOOD = "24.23.0"

describe("findKnownBadNodeVersion", () => {
  it("matches the whole >=24.21.0 <24.23.0 range on darwin and linux", () => {
    expect(findKnownBadNodeVersion("v24.21.0", "darwin")?.from).toBe("24.21.0")
    expect(findKnownBadNodeVersion("24.21.3", "linux")?.from).toBe("24.21.0")
    expect(findKnownBadNodeVersion("24.22.0", "darwin")?.from).toBe("24.21.0")
    expect(findKnownBadNodeVersion("24.22.9", "linux")?.from).toBe("24.21.0")
  })

  it("does not match the first fixed release or anything before the range", () => {
    expect(findKnownBadNodeVersion("24.23.0", "darwin")).toBeNull()
    expect(findKnownBadNodeVersion("24.20.9", "darwin")).toBeNull()
    expect(findKnownBadNodeVersion(BAD, "win32")).toBeNull()
  })
})

describe("guardDaemonNode", () => {
  it("refuses a known-bad version with the reason, the fix and the override name", () => {
    const chunks: string[] = []
    const code = guardDaemonNode({
      version: BAD,
      platform: "darwin",
      env: {},
      write: text => chunks.push(text),
    })
    expect(code).toBe(1)
    const message = chunks.join("")
    expect(message).toContain("v24.21.0")
    expect(message).toContain("setTypeOfService")
    expect(message).toContain(KNOWN_BAD_NODE_FIX)
    expect(message).toContain(`agentproto daemon install`)
    expect(message).toContain(NODE_GUARD_OVERRIDE_ENV)
  })

  it("allows a fixed version silently", () => {
    const chunks: string[] = []
    expect(
      guardDaemonNode({ version: GOOD, platform: "darwin", env: {}, write: text => chunks.push(text) }),
    ).toBeNull()
    expect(chunks).toEqual([])
  })

  it("allows a known-bad version only when the override is set, and warns loudly", () => {
    const chunks: string[] = []
    const code = guardDaemonNode({
      version: BAD,
      platform: "darwin",
      env: { [NODE_GUARD_OVERRIDE_ENV]: "1" },
      write: text => chunks.push(text),
    })
    expect(code).toBeNull()
    const message = chunks.join("")
    expect(message).toContain("WARNING")
    expect(message).toContain("setTypeOfService")
  })

  it("formats the refusal for humans", () => {
    const message = formatKnownBadNodeMessage(BAD, findKnownBadNodeVersion(BAD, "linux")!, "linux")
    expect(message).toContain("linux")
    expect(message).toContain("known-bad")
  })
})

describe("installed service definitions", () => {
  const argv = ["/usr/bin/node", "/path/cli.mjs", "serve"]

  it("extracts the Node binary from a plist and a unit", () => {
    const plist = renderPlist({ label: "sh.agentproto", fullArgv: argv, logPath: "/tmp/log", path: "/usr/bin", workingDirectory: "/home/u" })
    expect(extractPlistNodeBinary(plist)).toBe("/usr/bin/node")
    const unit = renderSystemdUnit({ fullArgv: argv, logPath: "/tmp/log", path: "/usr/bin", home: "/home/u" })
    expect(extractUnitExecBinary(unit)).toBe("/usr/bin/node")
  })

  it("refuses when the installed service will run a known-bad Node", async () => {
    const plist = renderPlist({
      label: "sh.agentproto",
      fullArgv: ["/opt/bad/node", "/path/cli.mjs", "serve"],
      logPath: "/tmp/log",
      path: "/usr/bin",
      workingDirectory: "/home/u",
    })
    const chunks: string[] = []
    const code = await guardInstalledServiceNode({
      definition: plist,
      kind: "plist",
      platform: "darwin",
      env: {},
      currentExecPath: "/opt/current/node",
      readVersion: async () => BAD,
      write: text => chunks.push(text),
    })
    expect(code).toBe(1)
    expect(chunks.join("")).toContain("v24.21.0")
  })

  it("allows when the installed service will run a fixed Node", async () => {
    const unit = renderSystemdUnit({
      fullArgv: ["/opt/good/node", "/path/cli.mjs", "serve"],
      logPath: "/tmp/log",
      path: "/usr/bin",
      home: "/home/u",
    })
    expect(
      await guardInstalledServiceNode({
        definition: unit,
        kind: "unit",
        platform: "linux",
        env: {},
        currentExecPath: "/opt/current/node",
        readVersion: async () => GOOD,
        write: () => undefined,
      }),
    ).toBeNull()
  })

  it("readNodeVersion returns the version of a real Node binary", async () => {
    expect(await readNodeVersion(process.execPath)).toMatch(/^\d+\.\d+\.\d+$/)
  })
})

describe("PATH self-heal keeps the installed Node binary", () => {
  it("renders the plist's existing Node even when the caller passes another", async () => {
    const writes: Array<{ path: string; data: string }> = []
    const run = async () => ({ code: 0, stdout: "", stderr: "" })
    await refreshPlistPathIfNeeded({
      plistPath: "/home/u/Library/LaunchAgents/sh.agentproto.plist",
      currentXml: renderPlist({
        label: "sh.agentproto",
        fullArgv: ["/old/node", "/path/cli.mjs", "serve"],
        logPath: "/tmp/log",
        path: "/usr/bin",
        workingDirectory: "/home/u",
      }),
      fullArgv: ["/current/node", "/path/cli.mjs", "serve"],
      logPath: "/tmp/log",
      freshPath: "/usr/bin:/bin",
      workingDirectory: "/home/u",
      run,
      write: () => undefined,
      writeFile: async (path, data) => {
        writes.push({ path, data })
      },
    })
    const rewritten = writes[0]?.data ?? ""
    expect(rewritten).toContain("<string>/old/node</string>")
    expect(rewritten).not.toContain("<string>/current/node</string>")
  })

  it("renders the unit's existing Node even when the caller passes another", async () => {
    const writes: Array<{ path: string; data: string }> = []
    const run = async () => ({ code: 0, stdout: "", stderr: "" })
    await refreshUnitPathIfNeeded({
      unitPath: "/home/u/.config/systemd/user/agentproto.service",
      currentUnit: renderSystemdUnit({
        fullArgv: ["/old/node", "/path/cli.mjs", "serve"],
        logPath: "/tmp/log",
        path: "/usr/bin",
        home: "/home/u",
      }),
      fullArgv: ["/current/node", "/path/cli.mjs", "serve"],
      logPath: "/tmp/log",
      home: "/home/u",
      freshPath: "/usr/bin:/bin",
      run,
      write: () => undefined,
      writeFile: async (path, data) => {
        writes.push({ path, data })
      },
    })
    const rewritten = writes[0]?.data ?? ""
    expect(rewritten).toContain("/old/node")
    expect(rewritten).not.toContain("/current/node")
  })
})

describe("PATH self-heal mismatch notice", () => {
  it("routes the one-line notice through the injectable sink", async () => {
    const lines: string[] = []
    const run = async () => ({ code: 0, stdout: "", stderr: "" })
    await refreshPlistPathIfNeeded({
      plistPath: "/home/u/Library/LaunchAgents/sh.agentproto.plist",
      currentXml: renderPlist({
        label: "sh.agentproto",
        fullArgv: ["/old/node", "/path/cli.mjs", "serve"],
        logPath: "/tmp/log",
        path: "/usr/bin",
        workingDirectory: "/home/u",
      }),
      fullArgv: ["/current/node", "/path/cli.mjs", "serve"],
      logPath: "/tmp/log",
      freshPath: "/usr/bin:/bin",
      workingDirectory: "/home/u",
      run,
      write: text => lines.push(text),
      writeFile: async () => undefined,
    })
    expect(lines.some((l) => l.includes("/old/node") && l.includes("agentproto daemon install"))).toBe(true)
    expect(lines.some((l) => l.includes("service definition updated"))).toBe(true)
  })
})

describe("daemon install refuses a known-bad Node before writing anything", () => {
  it("linux install stops on the guard and never calls systemctl", async () => {
    const calls: string[][] = []
    const systemctl = async (args: readonly string[]) => {
      calls.push([...args])
      return { code: 0, stdout: "", stderr: "" }
    }
    const code = await runLinuxInstall([], {
      home: "/tmp/no-such-home",
      systemctl,
      exec: async () => ({ code: 1, stdout: "", stderr: "" }),
      guardNode: () => 1,
    })
    expect(code).toBe(1)
    expect(calls).toEqual([])
  })

  it("launchd start stops before kickstart when the installed Node is refused", async () => {
    const calls: string[][] = []
    const run = async (args: string[]) => {
      calls.push([...args])
      return { code: 0, stdout: "", stderr: "" }
    }
    const code = await runStart(
      run,
      async () => null,
      1,
      async () => false,
      () => 1,
    )
    expect(code).toBe(1)
    expect(calls).toEqual([])
  })

  it("systemd start stops before systemctl when the installed Node is refused", async () => {
    const calls: string[][] = []
    const code = await runLinuxStart(
      {
        home: "/tmp/no-such-home",
        systemctl: async (args: readonly string[]) => {
          calls.push([...args])
          return { code: 0, stdout: "", stderr: "" }
        },
        exec: async () => ({ code: 1, stdout: "", stderr: "" }),
        guardNode: () => 1,
      },
      1,
    )
    expect(code).toBe(1)
    expect(calls).toEqual([])
  })
})

describe("onboarding preflight", () => {
  it("flags a known-bad Node as broken and blocking", async () => {
    const checks = await preflightStep.detect(createFakeContext({ nodeVersion: `v${BAD}` }))
    const bad = checks.find(c => c.id === "preflight.node-known-bad")
    expect(bad?.status).toBe("broken")
    expect(bad?.title).toBe("Node.js known issue")
    expect(bad?.fix).toBe(KNOWN_BAD_NODE_FIX)
    expect(preflightStep.stopIf?.(checks)).toContain("24.21.0")
  })

  it("stays quiet on a fixed Node", async () => {
    const checks = await preflightStep.detect(createFakeContext({ nodeVersion: `v${GOOD}` }))
    expect(checks.find(c => c.id === "preflight.node-known-bad")).toBeUndefined()
  })
})
