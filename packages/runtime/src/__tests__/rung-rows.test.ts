/**
 * `rungRowCleanup` — how a placement ladder disposes of a spent rung's error row.
 *
 * The contract the ladder depends on: a failed rung's settled `error` row is
 * dropped only when the walk actually REACHES the next rung, and only that
 * rung's own id is ever touched. A walk that stops on a non-advance failure
 * keeps its row (it is the caller's whole answer), and a concurrent spawn's
 * error row is never swallowed.
 */

import { describe, expect, it, vi } from "vitest"
import { rungRowCleanup } from "../spawn/session-spawn/rung-rows.js"

const makeRegistry = () => ({ forget: vi.fn((_id: string) => true) })

describe("rungRowCleanup", () => {
  it("forgets nothing by itself: a walk that stops keeps the failed rung's row", () => {
    const registry = makeRegistry()
    const rows = rungRowCleanup(registry)

    rows.track({ ok: false, details: { errorRowId: "sess_rung1" } })

    expect(registry.forget).not.toHaveBeenCalled()
  })

  it("forgets exactly the tracked row once the walk enters the next rung", () => {
    const registry = makeRegistry()
    const rows = rungRowCleanup(registry)

    rows.track({ ok: false, details: { errorRowId: "sess_rung1" } })
    rows.dropSpent()

    expect(registry.forget).toHaveBeenCalledTimes(1)
    expect(registry.forget).toHaveBeenCalledWith("sess_rung1")

    // Entering a third rung must not re-forget (nor forget anything else).
    rows.dropSpent()
    expect(registry.forget).toHaveBeenCalledTimes(1)
  })

  it("only ever touches the id the rung reported, never a row it was not told about", () => {
    const registry = makeRegistry()
    const rows = rungRowCleanup(registry)

    rows.track({ ok: false, details: { errorRowId: "sess_rung1" } })
    rows.dropSpent()

    expect(vi.mocked(registry.forget).mock.calls.map(([id]) => id)).toEqual(["sess_rung1"])
  })

  it("clears the tracked row on a success and ignores a failure with no error row", () => {
    const registry = makeRegistry()
    const rows = rungRowCleanup(registry)

    rows.track({ ok: false, details: { errorRowId: "sess_rung1" } })
    // The rung after it succeeded: nothing to drop, and a success never tracks.
    rows.track({ ok: true })
    rows.dropSpent()
    expect(registry.forget).not.toHaveBeenCalled()

    // A failure that settled no row (an early refusal) must not forget blindly.
    rows.track({ ok: false, details: { errorClass: "sandbox_capacity" } })
    rows.dropSpent()
    expect(registry.forget).not.toHaveBeenCalled()
  })
})
