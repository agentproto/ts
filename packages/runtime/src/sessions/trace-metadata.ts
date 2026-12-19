/**
 * Trace metadata derived from a session descriptor, kept out of sessions.ts
 * (runtime-freeze cap) and shared by the registry's traced-session wiring.
 */

import type { SessionDescriptor } from "./descriptor.js"
import type { SessionObserver, SessionTraceMetadata } from "./observer.js"

/** Build the trace metadata from a descriptor's existing fields; absent
 *  fields are omitted (never synthesized as placeholders). */
export function sessionTraceMetadata(desc: SessionDescriptor): SessionTraceMetadata {
  const harness = desc.harness ?? desc.adapterSlug
  const profileRef = desc.accessProfile?.profileRef
  return {
    ...(desc.origin !== undefined ? { origin: desc.origin } : {}),
    ...(harness !== undefined ? { harness } : {}),
    ...(desc.model !== undefined ? { model: desc.model } : {}),
    ...(profileRef !== undefined ? { profileRef } : {}),
    ...(desc.parentSessionId !== undefined ? { parentSessionId: desc.parentSessionId } : {}),
  }
}

/** Mark a session as traced and hand its descriptor's tags/metadata to the
 *  tracer before the first prompt opens the trace. No tracer ⇒ no call. */
export function markSessionTraced(
  tracedSessions: Set<string>,
  transcriptWriter: SessionObserver,
  langfuseTracer: SessionObserver | undefined,
  id: string,
  desc: SessionDescriptor,
): void {
  tracedSessions.add(id)
  if (langfuseTracer === undefined) return
  transcriptWriter.setSessionMetadata?.(id, sessionTraceMetadata(desc))
}
