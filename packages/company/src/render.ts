import { stringifyManifest } from "@agentproto/doctype"
import type { CompanyHandle } from "./types.js"

/** A company handle paired with its COMPANY.md body. */
export interface CompanyEntry {
  readonly company: CompanyHandle
  readonly body?: string | undefined
}

/**
 * Raised when the handle carries deprecated `structure` fields the canonical
 * writer never emits. Writing anyway would drop them silently, so the write is
 * refused and the file is left alone.
 */
export class CompanyLegacyFieldError extends Error {
  readonly code = "legacy_field_unwritable"
  readonly fields: readonly string[]
  readonly migration: string

  constructor(id: string, fields: readonly string[], migration: string) {
    super(
      `renderCompanyMd (AIP-6): id='${id}' carries deprecated ${fields.join(", ")} that the canonical writer does not emit; refusing to write it without them. Migrate first: ${migration}`,
    )
    this.name = "CompanyLegacyFieldError"
    this.fields = fields
    this.migration = migration
  }
}

const STRUCTURE_MIGRATION =
  "move the seats, holders and reporting lines to the company's AIP-22 office (positions, then reports_to), then remove them from structure"

const DEPRECATED_STRUCTURE = ["positions", "roles", "reports_to"] as const

function isEmpty(value: unknown): boolean {
  if (Array.isArray(value)) return value.length === 0
  if (typeof value === "object" && value !== null) return Object.keys(value).length === 0
  return value === undefined || value === null
}

/**
 * Render a COMPANY.md (or OBJECTIVE.md) document. Writers emit the canonical
 * names only: `schema: company/v1`, `doctype`, `id`, never `kind` or `slug`;
 * and never the deprecated `structure.positions`, `structure.roles` or
 * `structure.reports_to` (AIP-6: seats and reporting lines live in the AIP-22
 * office). A handle that still carries them is refused with
 * {@link CompanyLegacyFieldError} instead of being rewritten without them. The
 * handle's `warnings` are diagnostics, not frontmatter.
 */
export function renderCompanyMd(entry: CompanyEntry): string {
  const { company } = entry
  if (company.doctype === "role") {
    throw new Error(
      "renderCompanyMd (AIP-6): doctype 'role' moved to AIP-47: migrate the file to role/v1 and write it with the role verbs",
    )
  }
  const structureIn = (company as { structure?: Record<string, unknown> }).structure
  const present = DEPRECATED_STRUCTURE.filter((k) => !isEmpty(structureIn?.[k]))
  if (present.length > 0) {
    throw new CompanyLegacyFieldError(
      company.id,
      present.map((k) => `structure.${k}`),
      STRUCTURE_MIGRATION,
    )
  }
  const { schema: _schema, warnings: _warnings, doctype, id, ...fields } = company
  const data = JSON.parse(
    JSON.stringify({
      schema: "company/v1",
      doctype,
      id,
      ...fields,
    }),
  ) as Record<string, unknown>
  const structure = data.structure as Record<string, unknown> | undefined
  if (structure) {
    delete structure.positions
    delete structure.roles
    delete structure.reports_to
    if (Object.keys(structure).length === 0) delete data.structure
  }
  return stringifyManifest({ data, body: entry.body })
}
