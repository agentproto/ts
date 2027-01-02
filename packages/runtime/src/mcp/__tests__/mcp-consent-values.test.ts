/** The values of a consented import: one keychain namespace, and no placeholder the daemon would fill in. */

import { describe, expect, it } from "vitest"

import { expandEnvPlaceholders } from "../client-pool.js"
import { resolveConsentSecrets } from "../consent/secret-source.js"

describe("a consented value", () => {
  it("is refused when connecting would replace part of it with the daemon's own value", async () => {
    for (const value of ["${FIXTURE_DAEMON_VAR}", "Bearer ${fixture_daemon_var}", "a${FIXTURE_DAEMON_VAR:-b}c"]) {
      expect(expandEnvPlaceholders({ K: value }).K, value).not.toBe(value)
      expect(await resolveConsentSecrets("apr_1", ["PLAIN", "REF"], async ref => (ref.endsWith("/REF") ? value : "plain")), value).toEqual({
        ok: false,
        missing: [],
        placeholders: ["REF"],
      })
    }
  })

  it("is accepted as it is when connecting leaves it unchanged", async () => {
    for (const value of ["plain", "pa$$word", "${not closed", "$HOME"]) {
      expect(expandEnvPlaceholders({ K: value }).K).toBe(value)
      expect(await resolveConsentSecrets("apr_1", ["K"], async () => value)).toEqual({ ok: true, values: new Map([["K", value]]) })
    }
  })
})
