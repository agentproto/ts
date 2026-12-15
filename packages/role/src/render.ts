import { canonicalFrontmatter, stringifyManifest } from "@agentproto/doctype"
import type { RoleHandle } from "./types.js"

/** A role handle paired with its ROLE.md body. */
export interface RoleEntry {
  readonly role: RoleHandle
  readonly body?: string | undefined
}

/** Render a ROLE.md with the canonical `schema: role/v1` first. */
export function renderRoleMd(entry: RoleEntry): string {
  return stringifyManifest({
    data: canonicalFrontmatter(entry.role, {
      schema: "role/v1",
    }),
    body: entry.body,
  })
}
