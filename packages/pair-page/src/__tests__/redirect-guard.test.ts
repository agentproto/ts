import { describe, expect, it } from "vitest"
import { handoffLooped, REDIRECT_LOOP_WINDOW_MS } from "../lib/redirect-guard"

const memory = () => {
  const m = new Map<string, string>()
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) }
}

describe("handoffLooped", () => {
  it("lets the first hand-off through and flags an immediate return to the same target", () => {
    const s = memory()
    expect(handoffLooped(s, "abc", "/d/abc/apps/x/ui/", 1_000)).toBe(false)
    expect(handoffLooped(s, "abc", "/d/abc/apps/x/ui/", 2_000)).toBe(true)
  })

  it("tries again after the window, or for another target or pairing", () => {
    const s = memory()
    handoffLooped(s, "abc", "/n", 1_000)
    expect(handoffLooped(s, "abc", "/n", 1_000 + REDIRECT_LOOP_WINDOW_MS)).toBe(false)
    expect(handoffLooped(s, "abc", "/other", 1_000 + REDIRECT_LOOP_WINDOW_MS + 1)).toBe(false)
    expect(handoffLooped(s, "zzz", "/n", 1_000 + REDIRECT_LOOP_WINDOW_MS + 2)).toBe(false)
  })

  it("never blocks without usable storage", () => {
    expect(handoffLooped(undefined, "abc", "/n")).toBe(false)
    const broken = { getItem: () => { throw new Error("denied") }, setItem: () => { throw new Error("denied") } }
    expect(handoffLooped(broken, "abc", "/n")).toBe(false)
  })
})
