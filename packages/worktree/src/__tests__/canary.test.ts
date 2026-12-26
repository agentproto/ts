import { describe, it, expect } from "vitest"
import { isCanaryBranch } from "../canary.js"

describe("isCanaryBranch", () => {
  it.each(["canary/base-4b52ce7c27", "canary/main-12-26", "refs/heads/canary/x", "origin/canary/x", "refs/remotes/origin/canary/x"])("%s is canary", (n) => {
    expect(isCanaryBranch(n)).toBe(true)
  })
  it.each(["main", "feat/canary", "canary", "canaryx/y", "", null, undefined])("%s is not canary", (n) => {
    expect(isCanaryBranch(n as string | null | undefined)).toBe(false)
  })
})
