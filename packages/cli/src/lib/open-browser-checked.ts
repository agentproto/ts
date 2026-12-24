/**
 * Start the platform's opener on an address and say whether it took it: it started, and it exited 0, or it is still running when `waitMs` is up
 * (some Linux launchers stay). `false` when it is absent or exits non-zero, so the caller can give the address another way.
 *
 * Only builtin modules, so a test can run the real function in a process of its own with a fake launcher on the PATH.
 *
 * The child and the timer both stay referenced until the answer is known: with nothing else alive, a process whose opener has not yet exited
 * would otherwise leave on an empty event loop, with no message. Once it is known the child is released, so a launcher that stays does not hold
 * the command open.
 */

import { spawn } from "node:child_process"
import { platform } from "node:os"

export function openInBrowserChecked(address: string, waitMs = 4_000): Promise<boolean> {
  return new Promise(resolve => {
    const os = platform()
    const opener = os === "darwin" ? "open" : os === "win32" ? "cmd" : "xdg-open"
    const args = os === "win32" ? ["/c", "start", "", address] : [address]
    let settled = false
    let timer: NodeJS.Timeout | undefined
    let child: ReturnType<typeof spawn> | undefined
    const done = (ok: boolean): void => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      child?.unref()
      resolve(ok)
    }
    try {
      child = spawn(opener, args, { stdio: "ignore", detached: true })
    } catch {
      done(false)
      return
    }
    child.once("error", () => done(false))
    child.once("exit", code => done(code === 0))
    timer = setTimeout(() => done(true), waitMs)
  })
}
