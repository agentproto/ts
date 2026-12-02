import { describe, it, expect, afterEach, vi } from "vitest"
import { spawn } from "node:child_process"
import { createInterface } from "node:readline"
import {
  killTrackedChildTreesSync,
  registerChildPid,
  registeredChildPids,
  unregisterChildPid,
} from "../child-registry.js"

const isWindows = process.platform === "win32"

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM"
  }
}

async function waitGone(pids: number[], ms = 2000): Promise<void> {
  const deadline = Date.now() + ms
  while (pids.some(alive) && Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 25))
  }
}

// A wrapper that ignores SIGTERM and spawns a grandchild that ignores it too ,
// the shape of an npx/npm-exec wrapper over a real adapter. The grandchild
// prints its pid only after installing its handler, so a loaded machine can't
// deliver SIGTERM before it is ready to ignore it.
const WRAPPER = `
process.on("SIGTERM", () => {})
const { spawn } = require("node:child_process")
spawn(process.execPath, ["-e", 'process.on("SIGTERM", () => {}); console.log(String(process.pid)); setInterval(() => {}, 1000)'], { stdio: ["ignore", "inherit", "ignore"] })
setInterval(() => {}, 1000)
`

const spawned: number[] = []

afterEach(() => {
  for (const pid of spawned.splice(0)) {
    try {
      process.kill(pid, "SIGKILL")
    } catch {
      // gone , the expected case
    }
    unregisterChildPid(pid)
  }
})

async function startWrapper(): Promise<{ root: number; grandchild: number }> {
  const child = spawn(process.execPath, ["-e", WRAPPER], { stdio: ["ignore", "pipe", "inherit"] })
  spawned.push(child.pid as number)
  const rl = createInterface({ input: child.stdout! })
  const line = await new Promise<string>(resolve => rl.once("line", resolve))
  rl.close()
  const grandchild = Number(line.trim())
  spawned.push(grandchild)
  return { root: child.pid as number, grandchild }
}

describe("child registry", () => {
  it("ignores a pid that is not a live positive integer", () => {
    registerChildPid(undefined)
    registerChildPid(null)
    registerChildPid(0)
    registerChildPid(-1)
    registerChildPid(process.pid)
    expect(registeredChildPids()).toEqual([])
  })

  it("tracks and untracks a spawn root", () => {
    registerChildPid(123456)
    expect(registeredChildPids()).toContain(123456)
    unregisterChildPid(123456)
    expect(registeredChildPids()).not.toContain(123456)
  })

  it("is a no-op when nothing is tracked", () => {
    expect(killTrackedChildTreesSync()).toEqual({ roots: [], killed: [] })
  })

  it("drops every tracked root after a teardown, alive or not", () => {
    registerChildPid(111)
    registerChildPid(222)
    const kill = vi.fn(() => true)
    const res = killTrackedChildTreesSync({
      listProcesses: () => [],
      // 111 is still alive, 222 already exited without an exit event.
      isAlive: pid => pid === 111,
      kill,
      graceMs: 0,
    })
    expect(res.roots).toEqual([111])
    expect(kill).toHaveBeenCalledWith(111, "SIGKILL")
    expect(registeredChildPids()).toEqual([])
  })

  it.skipIf(isWindows)(
    "kills a tracked child that ignores SIGTERM, and its descendants",
    async () => {
      const { root, grandchild } = await startWrapper()
      expect(alive(root)).toBe(true)
      expect(alive(grandchild)).toBe(true)

      registerChildPid(root)
      const res = killTrackedChildTreesSync({ graceMs: 300 })

      expect(res.roots).toContain(root)
      expect(res.killed).toEqual(expect.arrayContaining([root, grandchild]))
      await waitGone([root, grandchild])
      expect(alive(root)).toBe(false)
      expect(alive(grandchild)).toBe(false)
      expect(registeredChildPids()).not.toContain(root)
    },
  )
})
