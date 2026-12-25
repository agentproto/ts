/**
 * A session without the harness's built-in tools (`toolRestrictions.native`):
 * the one place that decides whether a start may go ahead. Every
 * `startSession` spreads `nativeToolsStart`, so a harness that cannot do it is
 * refused on a launch, a restart, a resume and a continuation alike, and never
 * started with its tools on.
 */
import { NATIVE_TOOLS_UNENFORCEABLE, NativeToolsUnenforceableError } from "@agentproto/harness"
import type { AgentAdapterResolver } from "../../http/http-adapter-types.js"
import type { SessionToolRestrictions } from "../session-restrictions/types.js"

type Harness = Pick<NonNullable<Awaited<ReturnType<AgentAdapterResolver>>>, "nativeToolsOff">
type Restricted = Pick<SessionToolRestrictions, "native"> | undefined

const unenforceable = (slug: string): string =>
  `This agent runs without built-in tools, and ${slug} cannot be started that way (or not in the version installed here). ` +
  "Update agentproto, or run this agent with another coding agent, for example claude-code."

/** The start option for `harness`. Throws when the session needs it and the harness cannot. */
export function nativeToolsStart(slug: string, harness: Harness, restrictions: Restricted): { nativeTools?: "none" } {
  if (restrictions?.native !== "none") return {}
  if (harness.nativeToolsOff !== true) throw new NativeToolsUnenforceableError(unenforceable(slug))
  return { nativeTools: "none" }
}

export interface NativeToolsRefusal {
  ok: false
  code: typeof NATIVE_TOOLS_UNENFORCEABLE
  message: string
}

/** The same decision before a launch prepared anything. `elsewhere`: the session would run in a box or in a vendor's cloud. */
export function nativeToolsRefusal(input: {
  slug: string
  harness: Harness | null | undefined
  restrictions: Restricted
  elsewhere?: boolean
}): NativeToolsRefusal | undefined {
  if (input.restrictions?.native !== "none") return undefined
  const refuse = (message: string): NativeToolsRefusal => ({ ok: false, code: NATIVE_TOOLS_UNENFORCEABLE, message })
  if (input.elsewhere) {
    return refuse("This agent runs without built-in tools, which only works on this machine for now, not in a sandbox or a cloud agent. Start it without one.")
  }
  // No such harness: the launch refuses that itself, with its own message.
  if (!input.harness || input.harness.nativeToolsOff === true) return undefined
  return refuse(unenforceable(input.slug))
}

/**
 * What a launch records. `"none"` when it asks for it, or when a session that
 * has none starts another one or is resumed under a new id: it cannot get
 * them back that way. `"harness"`: the launch decided to leave them.
 */
export function nativeToolsForLaunch(
  asked: "none" | "harness" | undefined,
  from: ReadonlyArray<{ toolRestrictions?: SessionToolRestrictions } | undefined>,
): "none" | undefined {
  if (asked !== undefined) return asked === "none" ? "none" : undefined
  return from.some(row => row?.toolRestrictions?.native === "none") ? "none" : undefined
}

/** The refusal itself, from here or from the harness's own start. */
export function isNativeToolsRefusal(err: unknown): err is NativeToolsUnenforceableError {
  return err instanceof NativeToolsUnenforceableError
}

/** What a caller reads when a prompt had to start the session again and could not. HTTP status 400. */
export function nativeToolsRefusalBody(err: unknown): { error: typeof NATIVE_TOOLS_UNENFORCEABLE; message: string } | undefined {
  return isNativeToolsRefusal(err) ? { error: err.code, message: err.message } : undefined
}

/** In a resume's `catch`, where other failures only leave the session stopped: the caller must read this refusal, it says what to do. */
export function rethrowNativeToolsRefusal(err: unknown): void {
  if (isNativeToolsRefusal(err)) throw err
}
