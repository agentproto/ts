import { describe, expect, it } from "vitest"
import { canonicalPrUrl } from "../pr-url.js"

describe("canonicalPrUrl", () => {
  const PR = "https://github.com/o/r/pull/4225"

  it("drops a comment fragment, a sub-page and a query", () => {
    expect(canonicalPrUrl(`${PR}#issuecomment-7888057352`)).toBe(PR)
    expect(canonicalPrUrl(`${PR}/checks`)).toBe(PR)
    expect(canonicalPrUrl(`${PR}/files?w=1`)).toBe(PR)
    expect(canonicalPrUrl(`${PR}/`)).toBe(PR)
  })

  it("keeps a canonical url as is, trimmed", () => {
    expect(canonicalPrUrl(PR)).toBe(PR)
    expect(canonicalPrUrl(`  ${PR}\n`)).toBe(PR)
  })

  it("does not merge two PRs whose numbers share a prefix", () => {
    expect(canonicalPrUrl("https://github.com/o/r/pull/42")).not.toBe(canonicalPrUrl("https://github.com/o/r/pull/421"))
  })

  it("cuts a GitLab merge request url the same way", () => {
    expect(canonicalPrUrl("https://gitlab.com/g/p/-/merge_requests/7#note_1")).toBe(
      "https://gitlab.com/g/p/-/merge_requests/7",
    )
  })

  it("leaves text without a PR segment unchanged", () => {
    expect(canonicalPrUrl("https://github.com/o/r/issues/9#x")).toBe("https://github.com/o/r/issues/9#x")
  })
})
