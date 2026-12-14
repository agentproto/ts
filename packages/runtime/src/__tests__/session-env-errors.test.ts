/**
 * Direct tests for session-env.ts and session-errors.ts (moved verbatim out
 * of sessions.ts), plus a check that sessions.ts still re-exports them.
 */
import { describe, it, expect } from "vitest"

import * as sessions from "../sessions/sessions.js"
import {
  ADDITIONAL_READ_PATHS_ENV,
  APP_AGENT_META_KEY,
  APP_DATA_DIR_ENV,
  APP_DATA_DIR_META_KEY,
  APP_ID_ENV,
  CALLER_SESSION_ID_HEADER,
  PARENT_SESSION_ID_ENV,
  SESSION_ID_ENV,
  WORKSPACE_SLUG_ENV,
} from "../sessions/env.js"
import { SessionNotAliveError, SessionRetiredError, retiredErrorWire } from "../sessions/errors.js"

describe("sessions.ts re-exports", () => {
  it("re-exports the moved names unchanged", () => {
    expect(sessions.SESSION_ID_ENV).toBe(SESSION_ID_ENV)
    expect(sessions.WORKSPACE_SLUG_ENV).toBe(WORKSPACE_SLUG_ENV)
    expect(sessions.CALLER_SESSION_ID_HEADER).toBe(CALLER_SESSION_ID_HEADER)
    expect(sessions.SessionNotAliveError).toBe(SessionNotAliveError)
    expect(sessions.SessionRetiredError).toBe(SessionRetiredError)
    expect(sessions.retiredErrorWire).toBe(retiredErrorWire)
  })
})

describe("session env constants", () => {
  it("keeps the literal values", () => {
    expect(SESSION_ID_ENV).toBe("AGENTPROTO_SESSION_ID")
    expect(WORKSPACE_SLUG_ENV).toBe("AGENTPROTO_WORKSPACE_SLUG")
    expect(PARENT_SESSION_ID_ENV).toBe("AGENTPROTO_PARENT_SESSION_ID")
    expect(CALLER_SESSION_ID_HEADER).toBe("x-agentproto-caller-session-id")
    expect(APP_ID_ENV).toBe("AGENTPROTO_APP_ID")
    expect(APP_DATA_DIR_ENV).toBe("AGENTPROTO_APP_DATA_DIR")
    expect(APP_DATA_DIR_META_KEY).toBe("appDataDir")
    expect(APP_AGENT_META_KEY).toBe("appAgent")
    expect(ADDITIONAL_READ_PATHS_ENV).toBe("AGENTPROTO_ADDITIONAL_READ_PATHS")
  })
})

describe("SessionNotAliveError", () => {
  it("carries id, status and the caller-prefixed message", () => {
    const err = new SessionNotAliveError("sess_a", "exited", "agent_prompt")
    expect(err).toBeInstanceOf(Error)
    expect(err.name).toBe("SessionNotAliveError")
    expect(err.sessionId).toBe("sess_a")
    expect(err.status).toBe("exited")
    expect(err.message).toBe('agent_prompt: session "sess_a" is not alive (status=exited)')
  })
})

describe("SessionRetiredError", () => {
  it("superseded: names the successor", () => {
    const err = new SessionRetiredError("sess_a", "killed", "agent_prompt", "sess_b")
    expect(err).toBeInstanceOf(SessionNotAliveError)
    expect(err.name).toBe("SessionRetiredError")
    expect(err.code).toBe("session_superseded")
    expect(err.reason).toBe("superseded")
    expect(err.continuedTo).toBe("sess_b")
    expect(err.message).toBe(
      'agent_prompt: session "sess_a" was superseded by "sess_b" (session_superseded) — prompt "sess_b" instead',
    )
    expect(retiredErrorWire(err)).toEqual({
      error: "session_not_alive",
      reason: "superseded",
      message: err.message,
      status: "killed",
      continuedTo: "sess_b",
    })
  })

  it("retired: no successor", () => {
    const err = new SessionRetiredError("sess_a", "exited", "agent_prompt")
    expect(err.code).toBe("session_retired")
    expect(err.reason).toBe("retired")
    expect(err.continuedTo).toBeUndefined()
    expect(err.message).toBe(
      'agent_prompt: session "sess_a" is retired (session_retired) and is never revived automatically',
    )
    expect(retiredErrorWire(err)).toEqual({
      error: "session_not_alive",
      reason: "retired",
      message: err.message,
      status: "exited",
    })
  })
})
