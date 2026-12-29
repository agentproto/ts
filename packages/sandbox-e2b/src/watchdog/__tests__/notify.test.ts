import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { afterEach, describe, expect, it } from "vitest"
import { allNotifiers, commandNotifier, fileNotifier } from "../notify.js"
import type { Notice } from "../types.js"

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})
const dir = (): string => {
  const d = mkdtempSync(join(tmpdir(), "notify-"))
  dirs.push(d)
  return d
}
const notice = (kind: Notice["kind"], message: string): Notice => ({ id: "1", kind, at: 0, sandboxId: "sbx1", message, attempts: 0 })

describe("notifiers", () => {
  it("command notifier gets the text on stdin and the kind/sandbox in the environment", async () => {
    const out = join(dir(), "out")
    await commandNotifier(`cat > ${out}; echo "$WATCH_KIND $WATCH_SANDBOX" >> ${out}`).send(notice("down", "hello"))
    expect(readFileSync(out, "utf8")).toBe("hellodown sbx1\n")
  })

  it("a non-zero exit is not delivered", async () => {
    await expect(commandNotifier("exit 3").send(notice("down", "x"))).rejects.toThrow(/exited 3/)
  })

  it("a command that outlives its timeout is killed and not delivered", async () => {
    await expect(commandNotifier("sleep 10", { timeoutMs: 100 }).send(notice("down", "x"))).rejects.toThrow(
      "notify command timed out after 100 ms",
    )
  })

  it.skipIf(process.platform === "win32")("kills a subprocess holding stderr open after the shell exits", async () => {
    const started = join(dir(), "started")
    const finished = join(dir(), "finished")
    const notifier = commandNotifier(
      '( : > "$STARTED"; sleep 1; : > "$FINISHED" ) & exit 0',
      { timeoutMs: 500, env: { ...process.env, STARTED: started, FINISHED: finished } },
    )
    await expect(notifier.send(notice("down", "x"))).rejects.toThrow("notify command timed out after 500 ms")
    expect(existsSync(started)).toBe(true)
    await delay(1_000)
    expect(existsSync(finished)).toBe(false)
  })

  it("allNotifiers delivers in order and stops at the first failure", async () => {
    const f = join(dir(), "a.jsonl")
    await expect(allNotifiers([fileNotifier(f), commandNotifier("exit 1"), fileNotifier(f)]).send(notice("back", "m"))).rejects.toThrow()
    expect(readFileSync(f, "utf8").trim().split("\n")).toHaveLength(1)
  })
})
