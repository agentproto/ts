/**
 * Direct tests for `agentproto install runtime-profile/<name>`
 * (`commands/install-profile.ts`): the slug validation and the
 * missing-package path, which need no profile package on disk. Messages are
 * read off the code.
 */
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest"
import { runInstallProfile } from "../commands/install-profile.js"

let err: string[]

beforeEach(() => {
  err = []
  vi.spyOn(process.stderr, "write").mockImplementation((c: unknown) => {
    err.push(String(c))
    return true
  })
  vi.spyOn(process.stdout, "write").mockImplementation(() => true)
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe("runInstallProfile", () => {
  it("rejects a slug outside runtime-profile/", async () => {
    expect(await runInstallProfile("skill/foo", [])).toBe(2)
    expect(err.join("")).toBe(
      "agentproto install: expected slug starting with 'runtime-profile/', got 'skill/foo'.\n",
    )
  })

  it("rejects a profile name that is not lower-kebab", async () => {
    expect(await runInstallProfile("runtime-profile/Bad_Name", [])).toBe(2)
    expect(err.join("")).toBe("agentproto install: invalid profile name 'Bad_Name'. Lower-kebab only.\n")
    err.length = 0
    expect(await runInstallProfile("runtime-profile/9lives", [])).toBe(2)
    expect(err.join("")).toContain("invalid profile name '9lives'")
  })

  it("reports a profile package that cannot be loaded (--package override)", async () => {
    const pkg = "@agentproto/runtime-profile-does-not-exist-for-tests"
    expect(await runInstallProfile("runtime-profile/demo", ["--package", pkg])).toBe(1)
    const text = err.join("")
    expect(text).toContain(
      `agentproto install: could not load profile package '${pkg}'. Install it first with: npm i -g ${pkg}\n  cause: `,
    )
  })

  it("strict flag parsing throws on an unknown option", async () => {
    await expect(runInstallProfile("runtime-profile/demo", ["--nope"])).rejects.toThrow()
  })
})
