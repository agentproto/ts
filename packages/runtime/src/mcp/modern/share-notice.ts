/**
 * The message that tells the owner why sharing closed. What is kept is the
 * fields, never a ready text: they pass the shape check again each time the
 * message is built.
 */

import { validateDriveShareArgs } from "./drive-share.js"
import type { DriveShareArgs } from "./drive-client.js"

export interface ShareNotice {
  readonly fileId: string
  readonly emailAddress: string
  readonly role: DriveShareArgs["role"]
  /** The service proved the share; otherwise its outcome is unknown. */
  readonly proven: boolean
}

/** The text of a kept notice, or `undefined` when it does not pass the check. */
export function renderShareNotice(kept: unknown): string | undefined {
  if (!kept || typeof kept !== "object") return undefined
  const { fileId, emailAddress, role, proven } = kept as Record<string, unknown>
  const checked = validateDriveShareArgs({ fileId, emailAddress, role })
  if (!checked.ok || typeof proven !== "boolean") return undefined
  return [
    proven
      ? "A Google Drive share went through without the usual confirmation."
      : "The outcome of a Google Drive share is unknown: you were not asked to confirm it, and it may or may not have been applied.",
    `File id: ${checked.args.fileId}`,
    `Invited: ${checked.args.emailAddress} (${checked.args.role})`,
    "Sharing is closed until the daemon restarts. Please check the file's access in Drive.",
  ].join("\n")
}
