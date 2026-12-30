import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { wouldRefuseNow } from "../decision.js"
import { resetAnonymousOperatorPolicy } from "../policy.js"

let home: string
let prev: string | undefined
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "would-refuse-"))
  prev = process.env.AGENTPROTO_HOME
  process.env.AGENTPROTO_HOME = home
  resetAnonymousOperatorPolicy()
})
afterEach(async () => {
  if (prev === undefined) delete process.env.AGENTPROTO_HOME
  else process.env.AGENTPROTO_HOME = prev
  resetAnonymousOperatorPolicy()
  await rm(home, { recursive: true, force: true })
})

describe("wouldRefuseNow", () => {
  it.each(['{"defaults":{"identity":{"anonymousOperator":"allowed"}}}', '{"defaults":{"identity":{"anonymousOperator":{"refuse":["bogus"]}}}}', "{"])(
    "keeps the default acts closed on a setting it cannot read: %s",
    async text => {
      await writeFile(join(home, "config.json"), text)
      expect(wouldRefuseNow("permission_answer", { kind: "anonymous" })).toBe(true)
    },
  )
})
