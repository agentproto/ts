import { describe, expect, it } from "vitest"
import { accountState, accountStateChanged, type AccountHealthView } from "../index.js"

const spent: AccountHealthView = {
  profileRef: "a",
  state: "exhausted",
  until: "2026-11-15T15:45:00.000Z",
  untilBasis: "observed",
  reason: "usage limit reached",
  since: "2026-11-15T10:00:00.000Z",
  strikes: 1,
  remainingMs: 1,
}

describe("accountState", () => {
  it("a login that is gone comes before a spent quota: waiting would not help", () => {
    for (const state of ["expired", "missing", "rejected"] as const) {
      const s = accountState("a", { health: spent, login: { state } })
      expect(s).toEqual({ profileRef: "a", status: "login_required", loginProblem: state })
    }
  })

  it("a spent account says when it returns and why, and keeps the end of its login", () => {
    expect(accountState("a", { health: spent, login: { state: "expiring", expiresAt: "2026-11-16T00:00:00.000Z" } })).toEqual({
      profileRef: "a",
      status: "exhausted",
      until: spent.until,
      untilBasis: "observed",
      reason: "usage limit reached",
      loginExpiresAt: "2026-11-16T00:00:00.000Z",
    })
    expect(accountState("a", { health: { ...spent, state: "probing" } }).status).toBe("probing")
  })

  it("without a known login, only a real use makes it ok", () => {
    expect(accountState("a", {}).status).toBe("unknown")
    expect(accountState("a", { login: { state: "unknown" } }).status).toBe("unknown")
    expect(accountState("a", { login: { state: "unknown", proven: true } }).status).toBe("ok")
    expect(accountState("a", { login: { state: "ok" } }).status).toBe("ok")
    expect(accountState("a", { login: { state: "expiring", proven: true } }).status).toBe("expiring")
  })

  it("the end of a token that renews itself is not shown as the end of the login", () => {
    const expiresAt = "2026-11-16T00:00:00.000Z"
    expect(accountState("a", { login: { state: "unknown", proven: true, expiresAt } })).toEqual({ profileRef: "a", status: "ok" })
    expect(accountState("a", { login: { state: "ok", expiresAt } }).loginExpiresAt).toBe(expiresAt)
  })

  it("a later return time is not a change; another reason to log in is", () => {
    const a = accountState("a", { health: spent })
    expect(accountStateChanged(a, { ...a, until: "2026-11-20T00:00:00.000Z" })).toBe(false)
    expect(accountStateChanged(a, accountState("a", { login: { state: "ok" } }))).toBe(true)
    expect(accountStateChanged(accountState("a", { login: { state: "expired" } }), accountState("a", { login: { state: "missing" } }))).toBe(true)
  })
})
