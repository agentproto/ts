/** The answer to a prompt or a message the session could not take, for the errors that have a code of their own. */
import { PromptRefusedError, SessionNotAliveError, SessionRetiredError, retiredErrorWire } from "../sessions/errors.js"
import { nativeToolsRefusalBody } from "../tools/native-tools/enforce.js"

export function promptRefusal(err: unknown): { status: number; body: Record<string, unknown> } | undefined {
  if (err instanceof PromptRefusedError) return { status: 403, body: { error: err.code, message: err.message } }
  if (err instanceof SessionRetiredError) return { status: 409, body: retiredErrorWire(err) }
  if (err instanceof SessionNotAliveError) return { status: 409, body: { error: "session_not_alive", status: err.status } }
  const native = nativeToolsRefusalBody(err)
  return native === undefined ? undefined : { status: 400, body: native }
}
