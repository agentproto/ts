import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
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
    await expect(commandNotifier("sleep 5", { timeoutMs: 100 }).send(notice("down", "x"))).rejects.toThrow()
  })

  it("allNotifiers delivers in order and stops at the first failure", async () => {
    const f = join(dir(), "a.jsonl")
    await expect(allNotifiers([fileNotifier(f), commandNotifier("exit 1"), fileNotifier(f)]).send(notice("back", "m"))).rejects.toThrow()
    expect(readFileSync(f, "utf8").trim().split("\n")).toHaveLength(1)
  })
})
