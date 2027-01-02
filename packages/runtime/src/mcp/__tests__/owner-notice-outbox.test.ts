import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it, vi } from "vitest"
import { createOwnerNoticeOutbox } from "../owner-notice-outbox.js"

it("retries_a_message_that_could_not_be_sent_and_sends_it_once", async () => {
  const dir = mkdtempSync(join(tmpdir(), "notices-"))
  const file = join(dir, "notices.json")
  const sent: string[] = []
  let failures = 2
  const outbox = createOwnerNoticeOutbox({
    file,
    retryMs: 10,
    send: async entry => {
      if (failures-- > 0) throw new Error("down")
      sent.push((entry as { n: string }).n)
    },
  })
  try {
    await expect(outbox.post({ n: "one" })).resolves.toBeUndefined()
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual([{ n: "one" }])
    await vi.waitFor(() => expect(sent).toEqual(["one"]))
    await vi.waitFor(() => expect(JSON.parse(readFileSync(file, "utf8"))).toEqual([]))
  } finally {
    outbox.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})
