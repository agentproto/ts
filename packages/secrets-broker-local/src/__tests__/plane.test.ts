import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { BrokerError } from "@agentproto/secrets/broker"
import { LocalBrokerAgent } from "../agent.js"

describe("agent plane guard", () => {
  it("refuses an admin.sock path", () => {
    expect(() => new LocalBrokerAgent({ agentSocket: "/x/admin.sock" })).toThrow(BrokerError)
  })
  it("refuses an agent.sock that is a symlink to another name", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "plane-"))
    try {
      fs.writeFileSync(path.join(dir, "admin.sock"), "")
      fs.symlinkSync(path.join(dir, "admin.sock"), path.join(dir, "agent.sock"))
      expect(() => new LocalBrokerAgent({ agentSocket: path.join(dir, "agent.sock") })).toThrow(/plane|agent\.sock/)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
  it("accepts a not-yet-created agent.sock path", () => {
    expect(() => new LocalBrokerAgent({ agentSocket: "/nonexistent-dir/agent.sock" })).not.toThrow()
  })
})
