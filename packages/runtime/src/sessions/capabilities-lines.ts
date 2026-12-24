/** The body of `session_capabilities` / `GET /sessions/:id/capabilities`: the capabilities of the session, with the fiche of its native lines when it has one. */
import { nativeLinesView } from "../approvals/native-lines/view.js"
import { buildSessionCapabilities, type SessionCapabilities } from "./capabilities.js"
import type { NativeLinesView } from "../approvals/native-lines/view.js"
import type { SessionDescriptor } from "./types.js"

export type SessionCapabilitiesBody = SessionCapabilities & { nativeLines?: NativeLinesView }

export async function sessionCapabilitiesBody(
  desc: SessionDescriptor,
  pendingPermissions: number,
  ...rest: [mcpObservation?: Parameters<typeof buildSessionCapabilities>[2]]
): Promise<SessionCapabilitiesBody> {
  return { ...buildSessionCapabilities(desc, pendingPermissions, ...rest), ...(await nativeLinesView(desc.id)) }
}
