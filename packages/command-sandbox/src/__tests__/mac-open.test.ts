/**
 * An app session cannot ask macOS to open files or applications. A small application of the test's own writes a file when it is
 * opened; the same request without the confinement is the control.
 */

import { spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { buildSeatbeltProfile, resolveCommandSandbox, type SandboxPolicy } from "../index.js"
import { probeSeatbelt } from "./seatbelt-capability.js"

const LSREGISTER = "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"
const RULES = ["(deny lsopen)", "(deny appleevent-send)"]

describe("the rules of the macOS profile", () => {
  const policy: SandboxPolicy = { workspace: "/tmp/w", extraReadPaths: [], network: "allow" }
  it("are there for an app session, and for no other", () => {
    const zones = { readOnly: [], writable: [] }
    // With this machine's addresses closed too, but for a port or for none.
    const apps = [zones, { ...zones, localPorts: [4000] }, { ...zones, localPorts: [] }].map(z => buildSeatbeltProfile({ ...policy, zones: z }))
    for (const rule of RULES) {
      for (const app of apps) expect(app).toContain(rule)
      expect(buildSeatbeltProfile(policy)).not.toContain(rule)
      expect(buildSeatbeltProfile({ ...policy, writeScope: "workspace" })).not.toContain(rule)
    }
  })
})

// Required where the job says so: a runner that cannot confine must fail, not skip.
const runs = process.platform === "darwin" && (process.env.CONFINED_START_REQUIRED === "1" || probeSeatbelt().supported)
describe.runIf(runs)("an app session cannot ask macOS to open files or applications", () => {
  let root = "", app = "", data = "", bundle = "", opened = ""

  beforeAll(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "mac-open-")))
    app = join(root, "app"); data = join(app, "data"); bundle = join(data, "Opened.app"); opened = join(data, "opened")
    mkdirSync(join(bundle, "Contents", "MacOS"), { recursive: true })
    writeFileSync(join(bundle, "Contents", "Info.plist"), `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleExecutable</key><string>t</string><key>CFBundleIdentifier</key><string>test.mac-open.p${process.pid}</string><key>CFBundlePackageType</key><string>APPL</string><key>LSUIElement</key><true/></dict></plist>`)
    writeFileSync(join(bundle, "Contents", "MacOS", "t"), `#!/bin/sh\necho x > '${opened}'\n`)
    chmodSync(join(bundle, "Contents", "MacOS", "t"), 0o755)
  })
  afterAll(() => {
    spawnSync(LSREGISTER, ["-u", bundle])
    rmSync(root, { recursive: true, force: true })
  })

  const confined = (argv: string[], localPorts?: number[]) => {
    const [bin, ...args] = resolveCommandSandbox()!.wrap(argv, { workspace: app, extraReadPaths: [], network: "allow", zones: { readOnly: [app], writable: [data], ...(localPorts ? { localPorts } : {}) } })
    return spawnSync(bin!, args, { cwd: app, encoding: "utf8", timeout: 15_000 })
  }

  it("neither an application nor a file; the same request outside an app session opens it", async () => {
    // The command itself runs: what is refused is the opening.
    expect(confined(["/bin/sh", "-c", `echo ok > '${join(data, "ran")}'`]).status).toBe(0)
    for (const ports of [undefined, [4000]]) expect(confined(["/usr/bin/open", "-g", "-j", bundle], ports).status, String(ports)).not.toBe(0)
    writeFileSync(join(data, "note.txt"), "x")
    expect(confined(["/usr/bin/open", "-g", "-j", "-a", bundle, join(data, "note.txt")]).status).not.toBe(0)
    await new Promise(resolve => setTimeout(resolve, 3000))
    expect(existsSync(opened)).toBe(false)
    expect(spawnSync("/usr/bin/open", ["-g", "-j", bundle], { timeout: 15_000 }).status).toBe(0)
    await vi.waitFor(() => expect(existsSync(opened)).toBe(true), { timeout: 15_000 })
  }, 60_000)

  it("nor to send a message to an application", () => {
    // Asks the system what the profile allows; nothing is sent. Six programs are started, several seconds on a slow machine.
    const ask = "import ctypes,os,sys;print(ctypes.CDLL('/usr/lib/libSystem.dylib').sandbox_check(os.getpid(),sys.argv[1].encode(),0))"
    for (const ports of [undefined, [4000]]) {
      const answer = (op: string) => confined(["/usr/bin/python3", "-c", ask, op], ports).stdout.trim()
      expect([answer("lsopen"), answer("appleevent-send"), answer("process-fork")], String(ports)).toEqual(["1", "1", "0"])
    }
  }, 60_000)
})
