/**
 * Real Windows node-pty checks, run by the `cli-windows` workflow (skipped
 * elsewhere). They guard the installed native module's lifecycle, not just the
 * fake used by the platform-simulated unit tests in pty-factory.test.ts.
 *
 * Assertion limit: these exercise the public node-pty/wrapper API and assert
 * that signal-less stop and post-exit cleanup complete without error or logged
 * cleanup failure. They do not count OS console handles or enumerate conhost
 * processes, so they would not by themselves catch every console leak; the
 * unit tests pin the wrapper contract (one signal-less stop per lifecycle).
 */
import { describe, expect, it } from "vitest"
import { loadNodePtyFactory } from "../util/pty-factory.js"

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms)
    promise.then(
      value => {
        clearTimeout(timer)
        resolve(value)
      },
      err => {
        clearTimeout(timer)
        reject(err)
      },
    )
  })
}

describe.runIf(process.platform === "win32")("Windows PTY lifecycle (real node-pty)", () => {
  it("stops a running ConPTY when asked with a signal", async () => {
    const logs: string[] = []
    const result = await loadNodePtyFactory(message => logs.push(message))
    if (result.state !== "ok") throw new Error(result.error)
    const pty = result.factory({
      command: process.env.ComSpec ?? "cmd.exe",
      args: ["/d", "/c", "echo ready & ping -n 30 127.0.0.1 >nul"],
      cwd: process.cwd(),
      cols: 80,
      rows: 24,
    })
    const exited = new Promise<void>(resolve => pty.onExit(() => resolve()))
    await withTimeout(new Promise<void>(resolve => pty.onData(() => resolve())), 10_000, "first output")

    expect(() => pty.kill("SIGTERM")).not.toThrow()
    expect(() => pty.kill("SIGTERM")).not.toThrow()
    await withTimeout(exited, 10_000, "exit after stop")
    expect(logs).toEqual([])
  }, 20_000)

  it("releases the console after a normal process exit", async () => {
    const logs: string[] = []
    const result = await loadNodePtyFactory(message => logs.push(message))
    if (result.state !== "ok") throw new Error(result.error)
    const pty = result.factory({
      command: process.env.ComSpec ?? "cmd.exe",
      args: ["/d", "/c", "exit 0"],
      cwd: process.cwd(),
      cols: 80,
      rows: 24,
    })
    const exited = new Promise<number>(resolve => pty.onExit(evt => resolve(evt.exitCode)))

    expect(await withTimeout(exited, 10_000, "normal exit")).toBe(0)
    expect(() => pty.kill("SIGTERM")).not.toThrow()
    expect(() => pty.kill()).not.toThrow()
    expect(logs).toEqual([])
  }, 20_000)
})
