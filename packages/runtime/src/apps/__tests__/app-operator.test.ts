import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { mintSessionToken, revokeSessionTokens } from "../../sessions/credentials.js"
import { appOperatorUrl, resolveAppOperator } from "../app-operator.js"

const id = "sess_app_operator_fixture"
const appId = "@example/console"

beforeEach(() => vi.stubEnv("AGENTPROTO_OPERATOR_APPS", `${appId}, @other/console`))

afterEach(() => {
  revokeSessionTokens(id)
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

it("keeps app delegation on loopback and preserves the session's tool restrictions", () => {
  mintSessionToken(id)
  expect(appOperatorUrl(appId, "https://example.invalid", id, undefined, undefined)).toBeUndefined()
  const allowed = new Set(["console_item_create"])
  const denied = new Set(["console_stop_all"])
  const url = new URL(appOperatorUrl(appId, "http://127.0.0.1:18790", id, allowed, denied)!)
  expect(url.pathname).toBe("/apps/%40example%2Fconsole/ui")
  expect(url.search).toBe("")
  const token = new URLSearchParams(url.hash.slice(1)).get("operator")!
  expect(resolveAppOperator(appId, token)).toMatchObject({ sessionId: id, allowTools: allowed, denyTools: denied })
  expect(resolveAppOperator("@other/console", token)).toBeUndefined()
  expect(appOperatorUrl("@example/unconfigured", "http://127.0.0.1:18790", id, undefined, undefined)).toBeUndefined()
  expect(resolveAppOperator(appId, "not-a-grant")).toBeUndefined()
  revokeSessionTokens(id)
  expect(resolveAppOperator(appId, token)).toBeUndefined()
})

it("expires the browser grant without revoking the AgentProto session", () => {
  vi.useFakeTimers()
  mintSessionToken(id)
  const url = new URL(appOperatorUrl(appId, "http://localhost:18790", id, undefined, undefined)!)
  const token = new URLSearchParams(url.hash.slice(1)).get("operator")!
  expect(resolveAppOperator(appId, token)).toBeDefined()
  vi.advanceTimersByTime(31 * 60_000)
  expect(resolveAppOperator(appId, token)).toBeUndefined()
})
