import { describe, expect, it } from "vitest"

import { DAEMON_TOOL_NAMES } from "../daemon-tool-names.generated.js"
import { READ_ONLY_NATIVE_TOOLS } from "../default-action-declarations.js"

describe("default read-only declarations", () => {
  it("names only real daemon tools, once each", () => {
    const real = new Set<string>(DAEMON_TOOL_NAMES)
    expect(READ_ONLY_NATIVE_TOOLS.filter(n => !real.has(n))).toEqual([])
    expect(new Set(READ_ONLY_NATIVE_TOOLS).size).toBe(READ_ONLY_NATIVE_TOOLS.length)
  })

  it("keeps the audited exclusions out", () => {
    for (const n of ["file_read", "auth_profile_set_models", "cron_create", "agent_kill"]) {
      expect(READ_ONLY_NATIVE_TOOLS).not.toContain(n)
    }
  })
})
