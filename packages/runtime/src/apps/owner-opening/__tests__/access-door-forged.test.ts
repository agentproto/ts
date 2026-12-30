/** The door takes only an answer the engine itself made for this question: an `allow` built by hand is a refusal. */

import { describe, expect, it, vi } from "vitest"

import { binding, identity, person, raw } from "../../../access/__tests__/fixtures.js"
import { registryRead } from "../../../access/read.js"
import { judgeDoor } from "../access-door.js"

vi.mock("../../../access/decide.js", async original => ({
  ...(await original<typeof import("../../../access/decide.js")>()),
  decide: () => ({ allow: true, reason: "forged" }),
}))

describe("judgeDoor", () => {
  it("refuses an allow the engine did not make", () => {
    const parsed = registryRead(raw({ persons: [person("ada", { identities: [identity("42")] })], bindings: [binding("own")] }))
    if (parsed.state !== "ok") throw new Error(parsed.state)
    const verdict = judgeDoor({ switch: "registry", registry: parsed }, { subject: "42", appId: "@acme/notes", closedApps: [], remoteDenied: false, isolated: false, now: Date.now() })
    expect(verdict).toMatchObject({ ok: false, refusal: "access_refused" })
  })
})
