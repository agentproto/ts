/**
 * Waits for the tool-job tests that look at real I/O or real session events (a record on disk, a row
 * `killed`, a report, a settle).
 *
 * - `waitIo`: `vi.waitFor` with a 10 s budget and a short interval, for tests on real timers. Under fake
 *   timers `vi.waitFor` ADVANCES the fake clock by `interval` on every poll, so use `until` there.
 * - `until`: polls with `setImmediate` against a real-time deadline and never touches the fake clock, so a
 *   wait cannot carry a faked threshold (the 1 000 ms `afterMs`, the 2 s report window) past the moment the
 *   test acts. Only `setTimeout` / `clearTimeout` may be faked around it.
 */

import { vi } from "vitest"

const BUDGET_MS = 10_000

export function waitIo<T>(check: () => T | Promise<T>): Promise<T> {
  return vi.waitFor(check, { timeout: BUDGET_MS, interval: 25 })
}

export async function until(check: () => unknown | Promise<unknown>): Promise<void> {
  const deadline = Date.now() + BUDGET_MS
  for (;;) {
    try {
      await check()
      return
    } catch (err) {
      if (Date.now() >= deadline) throw err
    }
    await new Promise<void>(resolve => setImmediate(resolve))
  }
}
