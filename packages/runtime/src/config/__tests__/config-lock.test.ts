import { spawn } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { afterEach, describe, expect, it } from "vitest"
import { ConfigLockError, withConfigLock } from "../config-lock.js"
import { updateConfig } from "../update-config.js"

const here = dirname(fileURLToPath(import.meta.url))
const LOCK_MODULE = pathToFileURL(join(here, "..", "config-lock.ts")).href
const tmp = (): string => join(mkdtempSync(join(tmpdir(), "cfglock-")), "config.json")

/** Every child a test starts: whatever the test did (an assertion that failed, a timeout), none is left running after it. */
const spawned: Array<ReturnType<typeof spawn>> = []
afterEach(() => {
  for (const proc of spawned.splice(0)) if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL")
})

/** A child process that takes the lock, then does what `body` says. Prints "held" once it owns the lock. */
function child(script: string, args: string[]): { done: Promise<number | null>; held: Promise<void>; out: Promise<string>; pid: number; kill: () => void } {
  const proc = spawn(process.execPath, ["--input-type=module", "-e", script, ...args], { stdio: ["ignore", "pipe", "inherit"] })
  spawned.push(proc)
  const held = new Promise<void>(resolve => {
    proc.stdout.on("data", d => { if (String(d).includes("held")) resolve() })
  })
  const done = new Promise<number | null>(resolve => proc.on("exit", code => resolve(code)))
  const out = new Promise<string>(resolve => {
    let text = ""
    proc.stdout.on("data", d => { text += String(d) })
    proc.on("exit", () => resolve(text.trim()))
  })
  return { done, held, out, pid: proc.pid!, kill: () => proc.kill("SIGKILL") }
}

const WRITER = `
import { readFileSync, writeFileSync } from "node:fs"
const { withConfigLock } = await import(${JSON.stringify(LOCK_MODULE)})
import { writeFileSync as create, unlinkSync } from "node:fs"
const [path, key, n] = process.argv.slice(1)
let overlaps = 0
for (let i = 0; i < Number(n); i++) {
  await withConfigLock(path, async () => {
    // Nobody else may be inside at the same time: the marker file can only be created by one.
    try { create(path + ".inside", String(process.pid), { flag: "wx" }) } catch { overlaps++ }
    const cfg = JSON.parse(readFileSync(path, "utf8"))
    cfg[key] = (cfg[key] ?? 0) + 1
    await new Promise(r => setTimeout(r, 1)) // the read-change-write takes a moment
    writeFileSync(path, JSON.stringify(cfg))
    try { unlinkSync(path + ".inside") } catch {}
  }, { waitMs: 60000 })
}
process.exit(overlaps === 0 ? 0 : 3)
`

const PROBE = `
const { withConfigLock } = await import(${JSON.stringify(LOCK_MODULE)})
const got = await withConfigLock(process.argv[1], async () => "got", { waitMs: 300 }).catch(e => e.reason)
console.log(got === "got" ? "GOT" : String(got))
process.exit(0)
`

const HOLDER = `
const { withConfigLock } = await import(${JSON.stringify(LOCK_MODULE)})
// The timer keeps the process alive; the resolver kept on globalThis keeps the frame (and its lock) from being collected.
setInterval(() => {}, 1000)
await withConfigLock(process.argv[1], async () => { console.log("held"); await new Promise(r => { globalThis.keep = r }) })
`

describe("the configuration lock", () => {
  it("six real processes, 100 rounds each, never overlap and lose nothing", async () => {
    const path = tmp()
    writeFileSync(path, "{}")
    const keys = ["a", "b", "c", "d", "e", "f"]
    const kids = keys.map(k => child(WRITER, [path, k, "100"]))
    expect(await Promise.all(kids.map(k => k.done))).toEqual([0, 0, 0, 0, 0, 0])
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ a: 100, b: 100, c: 100, d: 100, e: 100, f: 100 })
  }, 120_000)

  it("a holder killed with kill -9 does not block the next writer: the system dropped its lock", async () => {
    const path = tmp()
    writeFileSync(path, "{}")
    const holder = child(HOLDER, [path])
    await holder.held
    holder.kill()
    await holder.done
    let ran = false
    await withConfigLock(path, async () => { ran = true }, { waitMs: 3000 })
    expect(ran).toBe(true)
  })

  it("a second call in the holder's own process does not let go of the holder's lock: another process is still refused while the holder works", async () => {
    const path = tmp()
    writeFileSync(path, "{}")
    let finish!: () => void
    const gate = new Promise<void>(resolve => { finish = resolve })
    let holderEntered!: () => void
    const entered = new Promise<void>(resolve => { holderEntered = resolve })
    const holder = withConfigLock(path, async () => { holderEntered(); await gate })
    await entered
    // A second call of the same process waits behind the holder (it tries, again and again, while the holder works).
    const second = withConfigLock(path, async () => undefined, { waitMs: 5000 })
    await new Promise(r => setTimeout(r, 150))
    const probe = child(PROBE, [path])
    const verdict = await new Promise<string>(resolve => probe.out.then(resolve))
    expect(verdict).toBe("busy")
    finish()
    await holder
    await second
  })

  it("a live holder is waited for, then refused with a clear error, and nothing runs", async () => {
    const path = tmp()
    const holder = child(HOLDER, [path])
    await holder.held
    let ran = false
    const err = await withConfigLock(path, async () => { ran = true }, { waitMs: 150 }).catch(e => e)
    expect(err).toBeInstanceOf(ConfigLockError)
    expect((err as ConfigLockError).reason).toBe("busy")
    expect(ran).toBe(false)
    holder.kill()
    await holder.done
  })

  it("works on a fresh home (the directory does not exist yet) and the lock file is owner-only", async () => {
    const path = join(tmp(), "..", "fresh", "nested", "config.json")
    await withConfigLock(path, async () => undefined)
    expect(statSync(`${path}.lock`).mode & 0o077).toBe(0)
  })

  it("a directory in the place of the lock is a clear refusal, not a loop", async () => {
    const path = tmp()
    mkdirSync(`${path}.lock`)
    const started = Date.now()
    const err = await withConfigLock(path, async () => undefined, { waitMs: 300 }).catch(e => e)
    expect(err).toBeInstanceOf(ConfigLockError)
    expect(Date.now() - started).toBeLessThan(3000)
  })

  it("a lock taken in the same process is waited for, then refused: the writer behind it never runs without the lock", async () => {
    const path = tmp()
    let ran = false
    const inner = withConfigLock(path, async () => {
      const err = await withConfigLock(path, async () => { ran = true }, { waitMs: 100 }).catch(e => e)
      expect(err).toBeInstanceOf(ConfigLockError)
    })
    await inner
    expect(ran).toBe(false)
  })

  it("updateConfig applies each change to what is there now: concurrent changes of different keys are all kept", async () => {
    const path = tmp()
    writeFileSync(path, "{}")
    await Promise.all([...Array(20).keys()].map(i => updateConfig(cfg => ({ config: { ...cfg, [`k${i}`]: i } as never, value: undefined }), { path })))
    const final = JSON.parse(readFileSync(path, "utf8"))
    expect(Object.keys(final).filter(k => k.startsWith("k")).length).toBe(20)
  })

  it("updateConfig refuses an unreadable file and writes nothing; the lock is let go", async () => {
    const path = tmp()
    writeFileSync(path, "{ not json")
    await expect(updateConfig(() => ({ config: {}, value: undefined }), { path })).rejects.toThrow(/not valid JSON/)
    expect(readFileSync(path, "utf8")).toBe("{ not json")
    // The lock was let go: the next writer is not kept out by it.
    await withConfigLock(path, async () => undefined, { waitMs: 500 })
  })
})
