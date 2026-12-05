/**
 * Direct tests for the env-over-config interval resolvers moved out of
 * `commands/serve.ts` into `commands/serve/env-resolvers.ts`, and for the
 * pure join helpers in `commands/serve/join.ts`. Expected values are read
 * off the code.
 */
import { afterEach, describe, it, expect, vi } from "vitest"
import { DEFAULT_SANDBOX_IDLE_REAP_AFTER_MS } from "@agentproto/runtime"
import {
  envMs,
  resolveCrashDetectIntervalMs,
  resolveIdleReapAfterMs,
  resolveRestartSweepIntervalMs,
  resolveSandboxIdleReapAfterMs,
  resolveTurnStallAfterMs,
} from "../commands/serve/env-resolvers.js"
import { joinDialUrl, parseJoinLabels } from "../commands/serve/join.js"

afterEach(() => {
  vi.unstubAllEnvs()
})

describe("resolveIdleReapAfterMs (off by default)", () => {
  it("env wins, a non-positive or malformed env reads as off", () => {
    vi.stubEnv("AGENTPROTO_IDLE_REAP_AFTER_MS", "5000")
    expect(resolveIdleReapAfterMs(9)).toBe(5000)
    vi.stubEnv("AGENTPROTO_IDLE_REAP_AFTER_MS", "0")
    expect(resolveIdleReapAfterMs(9)).toBe(0)
    vi.stubEnv("AGENTPROTO_IDLE_REAP_AFTER_MS", "abc")
    expect(resolveIdleReapAfterMs(9)).toBe(0)
  })
  it("falls back to config, else 0", () => {
    vi.stubEnv("AGENTPROTO_IDLE_REAP_AFTER_MS", "")
    expect(resolveIdleReapAfterMs(7000)).toBe(7000)
    expect(resolveIdleReapAfterMs(-1)).toBe(0)
    expect(resolveIdleReapAfterMs(undefined)).toBe(0)
  })
})

describe("resolveRestartSweepIntervalMs (off by default)", () => {
  it("same shape as the idle reaper", () => {
    vi.stubEnv("AGENTPROTO_RESTART_SWEEP_INTERVAL_MS", "1200")
    expect(resolveRestartSweepIntervalMs(5)).toBe(1200)
    vi.stubEnv("AGENTPROTO_RESTART_SWEEP_INTERVAL_MS", "-3")
    expect(resolveRestartSweepIntervalMs(5)).toBe(0)
    vi.stubEnv("AGENTPROTO_RESTART_SWEEP_INTERVAL_MS", "")
    expect(resolveRestartSweepIntervalMs(5)).toBe(5)
    expect(resolveRestartSweepIntervalMs(undefined)).toBe(0)
  })
})

describe("resolveSandboxIdleReapAfterMs (on by default)", () => {
  it("env wins and clamps at 0; malformed env defers to config", () => {
    vi.stubEnv("AGENTPROTO_SANDBOX_IDLE_REAP_AFTER_MS", "-5")
    expect(resolveSandboxIdleReapAfterMs(100)).toBe(0)
    vi.stubEnv("AGENTPROTO_SANDBOX_IDLE_REAP_AFTER_MS", "abc")
    expect(resolveSandboxIdleReapAfterMs(100)).toBe(100)
  })
  it("defaults to DEFAULT_SANDBOX_IDLE_REAP_AFTER_MS", () => {
    vi.stubEnv("AGENTPROTO_SANDBOX_IDLE_REAP_AFTER_MS", "")
    expect(resolveSandboxIdleReapAfterMs(undefined)).toBe(DEFAULT_SANDBOX_IDLE_REAP_AFTER_MS)
  })
})

describe("resolveCrashDetectIntervalMs / resolveTurnStallAfterMs", () => {
  it("env positive wins, non-positive disables, malformed yields undefined", () => {
    vi.stubEnv("AGENTPROTO_CRASH_DETECT_INTERVAL_MS", "250")
    expect(resolveCrashDetectIntervalMs(9)).toBe(250)
    vi.stubEnv("AGENTPROTO_CRASH_DETECT_INTERVAL_MS", "0")
    expect(resolveCrashDetectIntervalMs(9)).toBe(0)
    vi.stubEnv("AGENTPROTO_CRASH_DETECT_INTERVAL_MS", "x")
    expect(resolveCrashDetectIntervalMs(9)).toBeUndefined()
    vi.stubEnv("AGENTPROTO_TURN_STALL_AFTER_MS", "-1")
    expect(resolveTurnStallAfterMs(9)).toBe(0)
  })
  it("unset env passes the config value through", () => {
    vi.stubEnv("AGENTPROTO_CRASH_DETECT_INTERVAL_MS", "")
    vi.stubEnv("AGENTPROTO_TURN_STALL_AFTER_MS", "")
    expect(resolveCrashDetectIntervalMs(42)).toBe(42)
    expect(resolveTurnStallAfterMs(undefined)).toBeUndefined()
  })
})

describe("envMs", () => {
  it("returns { key: n } for a non-negative integer, else {}", () => {
    vi.stubEnv("AGENTPROTO_TEST_ENV_MS", "0")
    expect(envMs("AGENTPROTO_TEST_ENV_MS", "ttl")).toEqual({ ttl: 0 })
    vi.stubEnv("AGENTPROTO_TEST_ENV_MS", "1.5")
    expect(envMs("AGENTPROTO_TEST_ENV_MS", "ttl")).toEqual({})
    vi.stubEnv("AGENTPROTO_TEST_ENV_MS", "")
    expect(envMs("AGENTPROTO_TEST_ENV_MS", "ttl")).toEqual({})
  })
})

describe("join helpers", () => {
  it("joinDialUrl appends side=client and the encoded route", () => {
    expect(joinDialUrl("wss://rv.example/ws", "a b")).toBe("wss://rv.example/ws?side=client&t=a%20b")
    expect(joinDialUrl("wss://rv.example/ws?x=1", "r")).toBe("wss://rv.example/ws?x=1&side=client&t=r")
  })
  it("parseJoinLabels keeps well-formed pairs only", () => {
    expect(parseJoinLabels(undefined)).toBeUndefined()
    expect(parseJoinLabels("  ")).toBeUndefined()
    expect(parseJoinLabels("a=1, b = 2,bad,=x,c=")).toEqual({ a: "1", b: "2" })
    expect(parseJoinLabels("bad")).toBeUndefined()
  })
})
