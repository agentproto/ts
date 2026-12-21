import { describe, expect, it } from "vitest"
import { latestCheckRuns, latestChecks } from "../sentinel-latest-checks.js"

describe("latestCheckRuns", () => {
  it("drops a cancelled run superseded by a newer run of the same check", () => {
    expect(
      latestChecks([
        { name: "Provenance footer", conclusion: "cancelled", id: 10, workflow: "PR provenance footer" },
        { name: "Build", conclusion: "success", id: 11, workflow: "CI" },
        { name: "Provenance footer", conclusion: "success", id: 12, workflow: "PR provenance footer" },
      ]),
    ).toEqual([
      { name: "Build", conclusion: "success" },
      { name: "Provenance footer", conclusion: "success" },
    ])
  })

  it("keeps the newest run even when it is still running or the older one passed", () => {
    expect(
      latestCheckRuns([
        { name: "lint", conclusion: null, id: 30 },
        { name: "lint", conclusion: "success", id: 20 },
      ]),
    ).toEqual([{ name: "lint", conclusion: null, id: 30 }])
  })

  it("does not merge same-named checks of two different workflows", () => {
    const runs = [
      { name: "build", conclusion: "failure", id: 1, workflow: "A" },
      { name: "build", conclusion: "success", id: 2, workflow: "B" },
    ]
    expect(latestCheckRuns(runs)).toEqual(runs)
  })

  it("keeps a group whole when a run has no id", () => {
    const runs = [
      { name: "ci", conclusion: "cancelled" },
      { name: "ci", conclusion: "success", id: 5 },
    ]
    expect(latestCheckRuns(runs)).toEqual(runs)
  })
})
