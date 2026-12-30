/**
 * A session with its harness's built-in tools limited (`toolRestrictions.native`):
 * `none` (no built-in tool) or `web-search` (only web search). The one place
 * that decides whether a start may go ahead. Every `startSession` spreads
 * `nativeToolsStart`, so a harness that cannot do it is refused on a launch, a
 * restart, a resume and a continuation alike, and never started with more tools.
 */
import { NATIVE_TOOLS_UNENFORCEABLE, NativeToolsUnenforceableError } from "@agentproto/harness"
import type { AgentAdapterResolver } from "../../http/http-adapter-types.js"
import type { SessionToolRestrictions } from "../session-restrictions/types.js"
import type { NativeToolsMode } from "./declared.js"

type Harness = Pick<NonNullable<Awaited<ReturnType<AgentAdapterResolver>>>, "nativeToolsOff" | "nativeToolsWebSearch">
type Restricted = Pick<SessionToolRestrictions, "native"> | undefined

const supports = (harness: Harness | null | undefined, mode: NativeToolsMode): boolean =>
  harness?.nativeToolsOff === true && (mode === "none" || harness.nativeToolsWebSearch === true)

const phrase = (mode: NativeToolsMode): string =>
  mode === "web-search" ? "keeps web search as its only built-in tool" : "runs without built-in tools"

const unenforceable = (slug: string, mode: NativeToolsMode): string =>
  `This agent ${phrase(mode)}, and ${slug} cannot be started that way (or not in the version installed here). ` +
  "Update agentproto, or run this agent with another coding agent, for example claude-code."

/** The start option for `harness`. Throws when the session needs it and the harness cannot. */
export function nativeToolsStart(slug: string, harness: Harness, restrictions: Restricted): { nativeTools?: NativeToolsMode } {
  const mode = restrictions?.native
  if (mode === undefined) return {}
  if (!supports(harness, mode)) throw new NativeToolsUnenforceableError(unenforceable(slug, mode))
  return { nativeTools: mode }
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
  const mode = input.restrictions?.native
  if (mode === undefined) return undefined
  const refuse = (message: string): NativeToolsRefusal => ({ ok: false, code: NATIVE_TOOLS_UNENFORCEABLE, message })
  if (input.elsewhere) {
    return refuse(
      `This agent ${phrase(mode)}, which only works on this machine for now, not in a sandbox or a cloud agent. Start it without one.`,
    )
  }
  // No such harness: the launch refuses that itself, with its own message.
  if (!input.harness || supports(input.harness, mode)) return undefined
  return refuse(unenforceable(input.slug, mode))
}

const strictestNative = (from: ReadonlyArray<{ toolRestrictions?: SessionToolRestrictions } | undefined>): NativeToolsMode | undefined => {
  let inherited: NativeToolsMode | undefined
  for (const row of from) {
    const native = row?.toolRestrictions?.native
    if (native === "none") return "none"
    if (native === "web-search") inherited = "web-search"
  }
  return inherited
}

/**
 * What a launch records. A mode is carried from the request and the sessions
 * above it, never softened by a stricter parent: a child of `none` stays
 * `none`. `"harness"` leaves the tools to the launching path (absent).
 */
export function nativeToolsForLaunch(
  asked: NativeToolsMode | "harness" | undefined,
  from: ReadonlyArray<{ toolRestrictions?: SessionToolRestrictions } | undefined>,
): NativeToolsMode | undefined {
  const inherited = strictestNative(from)
  if (asked === "harness") return undefined
  if (asked === undefined) return inherited
  if (asked === "none") return "none"
  return inherited === "none" ? "none" : "web-search"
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
