import { execFileSync, spawn, type ChildProcess } from "node:child_process"
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it } from "vitest"

import { DISK_LOST_EXIT_CODE, missingVolume, waitForVolume } from "../util/disk-loss-watch.js"

const MODULE = fileURLToPath(new URL("../util/disk-loss-watch.ts", import.meta.url))
const dirs: string[] = []
const children: ChildProcess[] = []

afterEach(() => {
  for (const child of children.splice(0)) child.kill("SIGKILL")
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "disk-loss-"))
  dirs.push(dir)
  return dir
}

/** A process that watches `file` the way the daemon does. */
function watcher(file: string, body: string, onLost = `process.exit(${DISK_LOST_EXIT_CODE})`) {
  const script = join(tempDir(), "watch.mts")
  writeFileSync(
    script,
    `import fs from "node:fs"
import { startDiskLossWatch } from ${JSON.stringify(MODULE)}
startDiskLossWatch({ files: [${JSON.stringify(file)}], intervalMs: 50, graceMs: 300, onLost: () => { ${onLost} } })
setInterval(() => {}, 1000)
${body}`,
  )
  const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", script], {
    stdio: ["ignore", "pipe", "pipe"],
  })
  children.push(child)
  let output = ""
  child.stdout.on("data", chunk => (output += chunk))
  child.stderr.on("data", chunk => (output += chunk))
  const ended = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve =>
    child.once("exit", (code, signal) => resolve({ code, signal })),
  )
  const saw = async (text: string): Promise<void> => {
    while (!output.includes(text)) await new Promise(resolve => setTimeout(resolve, 20))
  }
  return { ended, saw, output: () => output }
}

// Closing the watched descriptor from the main thread makes the worker's read
// fail for good, as a dropped volume does.
const LOSE = `setTimeout(() => { for (const fd of fs.readdirSync("/dev/fd").map(Number)) {
  try { if (fs.fstatSync(fd).ino === fs.statSync(FILE).ino) fs.closeSync(fd) } catch {} } }, 300)`

describe("startDiskLossWatch", () => {
  it("runs the orderly shutdown once a watched file is dead", async () => {
    const file = join(tempDir(), "entry.mjs")
    writeFileSync(file, "x")
    const run = watcher(file, `const FILE = ${JSON.stringify(file)}\n${LOSE}`)
    expect(await run.ended).toEqual({ code: DISK_LOST_EXIT_CODE, signal: null })
    expect(run.output()).toContain("disk lost: EBADF")
  })

  it("watches a file that is written after the start", async () => {
    const file = join(tempDir(), "runtime.json")
    const run = watcher(
      file,
      `const FILE = ${JSON.stringify(file)}\nsetTimeout(() => fs.writeFileSync(FILE, "{}"), 100)\n${LOSE}`,
    )
    expect(await run.ended).toEqual({ code: DISK_LOST_EXIT_CODE, signal: null })
  })

  it("kills the process when its main thread is stuck", async () => {
    const file = join(tempDir(), "entry.mjs")
    writeFileSync(file, "x")
    const run = watcher(file, `const FILE = ${JSON.stringify(file)}\n${LOSE}\nsetTimeout(() => { for (;;); }, 320)`)
    expect(await run.ended).toEqual({ code: null, signal: "SIGKILL" })
    expect(run.output()).toContain("killing the process")
  })

  it("leaves a busy process alone, and one whose file was replaced", async () => {
    const file = join(tempDir(), "entry.mjs")
    writeFileSync(file, "x")
    const run = watcher(file, `setTimeout(() => {
      const end = Date.now() + 1200
      console.log("busy")
      while (Date.now() < end);
      console.log("alive")
    }, 200)`)
    await run.saw("busy")
    writeFileSync(`${file}.new`, "y")
    renameSync(`${file}.new`, file)
    await run.saw("alive")
    expect(run.output()).not.toContain("disk lost")
  })

  // The real thing: a volume force-detached under the process.
  it.runIf(process.platform === "darwin" && process.env.AGENTPROTO_TEST_DISK_IMAGE === "1")(
    "notices a volume that was pulled and mounted again",
    async () => {
      const dir = tempDir()
      const image = join(dir, "volume.dmg")
      const mount = join(dir, "mount")
      const attach = (): void =>
        void execFileSync("hdiutil", ["attach", image, "-mountpoint", mount, "-nobrowse", "-quiet"])
      execFileSync("hdiutil", ["create", "-size", "8m", "-fs", "APFS", "-volname", "disk-loss-test", "-quiet", image])
      attach()
      try {
        const file = join(mount, "entry.mjs")
        writeFileSync(file, "x")
        const run = watcher(file, `setTimeout(() => console.log("ready"), 300)`)
        await run.saw("ready")
        execFileSync("hdiutil", ["detach", mount, "-force", "-quiet"])
        attach()
        expect(await run.ended).toEqual({ code: DISK_LOST_EXIT_CODE, signal: null })
        expect(run.output()).toMatch(/disk lost: E\w+ reading/)
      } finally {
        execFileSync("hdiutil", ["detach", mount, "-force", "-quiet"])
      }
    },
    30_000,
  )
})

describe("waitForVolume", () => {
  it("only cares about volumes that are not mounted", () => {
    const none = (): boolean => false
    expect(missingVolume("/Volumes/Disk/work", none)).toBe("/Volumes/Disk")
    expect(missingVolume("/run/media/me/disk/work", none)).toBe("/run/media/me/disk")
    expect(missingVolume("/home/me/work", none)).toBeUndefined()
    expect(missingVolume("/Volumes/Disk/work", path => path === "/Volumes/Disk")).toBeUndefined()
  })

  it("waits longer each time, up to a minute, then lets the boot go on", async () => {
    const waits: number[] = []
    const lines: string[] = []
    await waitForVolume("/Volumes/Disk/work", {
      exists: () => waits.length >= 7,
      sleep: async ms => void waits.push(ms),
      log: line => void lines.push(line),
    })
    expect(waits).toEqual([2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000])
    expect(lines.at(-1)).toContain("back")
  })

  it("does not slow a normal boot", async () => {
    const lines: string[] = []
    await waitForVolume(tmpdir(), { log: line => void lines.push(line) })
    expect(lines).toEqual([])
  })
})
