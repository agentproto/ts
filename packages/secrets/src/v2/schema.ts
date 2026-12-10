/**
 * AIP-19 `secrets/v2` — zod schema, types and cross-field validator.
 *
 * Faithful to the v2 draft (Part A). v1 files (no `schema: secrets/v2`)
 * are untouched by this module. Values are NEVER representable here: any
 * value-carrying field name is rejected at every level of an entry.
 */

import { z } from "zod"

export const SECRETS_V2_SCHEMA_ID = "secrets/v2" as const

/** Field names that would carry a secret value. Rejected at every depth of a v2 entry. */
export const FORBIDDEN_VALUE_FIELDS = [
  "value",
  "plaintext",
  "ciphertext",
  "secret",
  "data",
  "key",
  "token",
] as const

/** host[:port]; a leading `*.` needs >= 2 labels after it (never a whole TLD), same rule as origins. */
const HOST_RE =
  /^(\*\.[a-z0-9-]+\.[a-z0-9.-]*[a-z0-9]|[a-z0-9]([a-z0-9.-]*[a-z0-9])?)(:[0-9]{1,5})?$/
/** scheme + host[:port], no path. `*.` needs >= 2 labels after it and never matches the bare domain. */
const ORIGIN_RE =
  /^https?:\/\/(\*\.[a-z0-9-]+\.[a-z0-9.-]*[a-z0-9]|[a-z0-9]([a-z0-9.-]*[a-z0-9])?)(:[0-9]{1,5})?$/
const SLUG_RE = /^([a-z][a-z0-9-]*[a-z0-9]\/)?[a-z][a-z0-9-]*[a-z0-9]$/
const ENV_RE = /^[A-Z][A-Z0-9_]*$/

export const egressPolicySchema = z
  .object({
    unknownHosts: z.enum(["closed", "open"]).optional(),
    allowHosts: z.array(z.string().regex(HOST_RE)).optional(),
    sessionTtl: z.string().regex(/^[0-9]+(s|m|h)$/).optional(),
  })
  .strict()

export const egressLocationSchema = z
  .object({
    in: z.literal("header"),
    name: z.string().regex(/^[a-z0-9-]+$/),
    scheme: z.enum(["bearer", "basic", "raw", "userraw"]),
    user: z.string().regex(/^[^:\s]+$/).optional(),
  })
  .strict()

export const egressPartSchema = z
  .object({
    name: z.string().regex(/^[a-z][a-z0-9_]*$/),
    env: z.string().regex(ENV_RE).optional(),
    optional: z.boolean().optional(),
    fakePrefix: z.string().regex(/^[A-Za-z0-9_-]{1,16}$/).optional(),
  })
  .strict()

export const HTTP_METHODS = ["GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE"] as const

export const egressSchema = z
  .object({
    profile: z.string().regex(/^[a-z][a-z0-9-]*$/).optional(),
    mode: z.enum(["inject", "sign"]).optional(),
    origins: z.array(z.string().regex(ORIGIN_RE)).min(1),
    methods: z.array(z.enum(HTTP_METHODS)).optional(),
    paths: z.array(z.string().regex(/^\//)).optional(),
    locations: z.array(egressLocationSchema).optional(),
    maxOccurrences: z.literal(1).optional(),
    allowPrivate: z.boolean().optional(),
    fake: z
      .object({
        form: z.enum(["format-preserving", "placeholder"]).optional(),
        env: z.string().regex(ENV_RE).optional(),
        prefixes: z.array(z.string()).optional(),
      })
      .strict()
      .optional(),
    parts: z.array(egressPartSchema).min(2).optional(),
    sign: z.enum(["aws-sigv4", "ovh-1"]).optional(),
    approval: z.object({ extend: z.literal("human").optional() }).strict().optional(),
  })
  .strict()

export const secretEntryV2Schema = z
  .object({
    slug: z.string().regex(SLUG_RE),
    name: z.string().min(1).max(80),
    description: z.string().max(2000),
    kind: z.enum(["opaque", "oauth", "keypair", "json", "composite"]).optional(),
    access: z.record(z.string(), z.unknown()).optional(),
    audit: z.record(z.string(), z.unknown()).optional(),
    tags: z.array(z.string()).optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
    backend: z.string().optional(),
    egress: egressSchema.optional(),
  })
  .strict()

export const secretsFrontmatterV2Schema = z
  .object({
    /** Identifier carried by authored definitions (`defineSecrets`); not required in a manifest. */
    id: z.string().optional(),
    schema: z.literal(SECRETS_V2_SCHEMA_ID).optional(),
    egressPolicy: egressPolicySchema.optional(),
    secrets: z.array(secretEntryV2Schema).min(1),
  })
  .strict()

export type EgressPolicy = z.infer<typeof egressPolicySchema>
export type EgressLocation = z.infer<typeof egressLocationSchema>
export type EgressPart = z.infer<typeof egressPartSchema>
export type Egress = z.infer<typeof egressSchema>
export type SecretEntryV2 = z.infer<typeof secretEntryV2Schema>
export type SecretsFrontmatterV2 = z.infer<typeof secretsFrontmatterV2Schema>

export class SecretsV2Error extends Error {
  readonly issues: string[]
  constructor(issues: string[]) {
    super(`secrets/v2: ${issues.join("; ")}`)
    this.name = "SecretsV2Error"
    this.issues = issues
  }
}

/** True when the raw frontmatter opts in to v2. */
export function isSecretsV2(raw: unknown): boolean {
  return (
    typeof raw === "object" &&
    raw !== null &&
    (raw as { schema?: unknown }).schema === SECRETS_V2_SCHEMA_ID
  )
}

function findForbidden(node: unknown, path: string, out: string[]): void {
  if (Array.isArray(node)) {
    node.forEach((x, i) => findForbidden(x, `${path}[${i}]`, out))
    return
  }
  if (node && typeof node === "object") {
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      const here = path ? `${path}.${k}` : k
      if ((FORBIDDEN_VALUE_FIELDS as readonly string[]).includes(k)) {
        out.push(`${here}: value-carrying field '${k}' is forbidden (manifests never hold values)`)
      }
      findForbidden(v, here, out)
    }
  }
}

/** Cross-field rules (JSON Schema if/then/allOf) that zod cannot express cleanly. */
function crossFieldIssues(fm: SecretsFrontmatterV2): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  fm.secrets.forEach((e, i) => {
    const at = `secrets[${i}]`
    if (seen.has(e.slug)) out.push(`${at}.slug: duplicate slug '${e.slug}'`)
    seen.add(e.slug)
    const g = e.egress
    if (g) {
      const mode = g.mode ?? "inject"
      if (mode === "sign") {
        if (!g.sign) out.push(`${at}.egress: mode 'sign' requires 'sign'`)
        if (!g.parts) out.push(`${at}.egress: mode 'sign' requires 'parts'`)
      }
      if (g.sign && g.mode !== "sign") out.push(`${at}.egress: 'sign' requires mode 'sign'`)
      if (g.sign && !g.parts) out.push(`${at}.egress: 'sign' requires 'parts'`)
      if (mode === "inject" && g.sign) out.push(`${at}.egress: mode 'inject' cannot carry 'sign'`)
      if (e.kind === "composite" && !g.parts) {
        out.push(`${at}: kind 'composite' requires egress.parts (>= 2)`)
      }
      if (g.parts && e.kind !== "composite") {
        out.push(`${at}: egress.parts requires kind 'composite'`)
      }
      if (g.parts) {
        const names = new Set<string>()
        for (const p of g.parts) {
          if (names.has(p.name)) out.push(`${at}.egress.parts: duplicate part '${p.name}'`)
          names.add(p.name)
        }
      }
    } else if (e.kind === "composite") {
      out.push(`${at}: kind 'composite' requires an egress block with parts`)
    }
  })
  return out
}

/**
 * Validate a raw (already YAML-parsed) v2 frontmatter. Throws `SecretsV2Error`
 * listing every issue; returns the typed frontmatter otherwise.
 */
export function validateSecretsV2(raw: unknown): SecretsFrontmatterV2 {
  if ((raw as { schema?: unknown } | null)?.schema !== SECRETS_V2_SCHEMA_ID) {
    throw new SecretsV2Error([`schema: must be "${SECRETS_V2_SCHEMA_ID}"`])
  }
  const forbidden: string[] = []
  const entries = (raw as { secrets?: unknown } | null)?.secrets
  if (Array.isArray(entries)) entries.forEach((e, i) => findForbidden(e, `secrets[${i}]`, forbidden))
  const res = secretsFrontmatterV2Schema.safeParse(raw)
  const issues = [...forbidden]
  if (!res.success) {
    for (const i of res.error.issues) {
      const p = i.path.join(".")
      // Unrecognized forbidden keys are already reported with a clearer message.
      if (forbidden.some((f) => f.startsWith(p + ":")) && i.code === "unrecognized_keys") continue
      issues.push(`${p || "(root)"}: ${i.message}`)
    }
  }
  if (res.success) issues.push(...crossFieldIssues(res.data))
  if (issues.length) throw new SecretsV2Error(issues)
  return (res as { data: SecretsFrontmatterV2 }).data
}

/**
 * v1 files must not smuggle v2 constructs: `egress`, `egressPolicy`,
 * `kind: composite` need the explicit `schema: secrets/v2` declaration.
 */
export function v1SmuggledV2Issues(raw: unknown): string[] {
  const out: string[] = []
  if (!raw || typeof raw !== "object") return out
  const r = raw as { egressPolicy?: unknown; secrets?: unknown }
  if (r.egressPolicy !== undefined) out.push("egressPolicy requires `schema: secrets/v2`")
  if (Array.isArray(r.secrets)) {
    r.secrets.forEach((e, i) => {
      if (e && typeof e === "object") {
        const x = e as { egress?: unknown; kind?: unknown }
        if (x.egress !== undefined) out.push(`secrets[${i}].egress requires \`schema: secrets/v2\``)
        if (x.kind === "composite") out.push(`secrets[${i}].kind 'composite' requires \`schema: secrets/v2\``)
      }
    })
  }
  return out
}

/** The v1 env binding name(s) of an entry: `metadata.bindings.env` (string, string[] or record). */
export function envBindings(entry: { metadata?: Record<string, unknown> }): string[] {
  const b = (entry.metadata?.bindings ?? undefined) as { env?: unknown } | undefined
  const env = b?.env
  if (typeof env === "string" && env) return [env]
  if (Array.isArray(env)) return env.filter((x): x is string => typeof x === "string" && x.length > 0)
  if (env && typeof env === "object") return Object.values(env).filter((x): x is string => typeof x === "string" && x.length > 0)
  return []
}

/**
 * Blind-only: carries `egress` and no `bindings.env`. No consumer may ever be
 * handed the value — a host MUST NOT fall back to env delivery (v2 §3).
 */
export function isBlindOnly(entry: { egress?: unknown; metadata?: Record<string, unknown> }): boolean {
  return entry.egress !== undefined && envBindings(entry).length === 0
}

/**
 * Env delivery decision for a host. Returns the env variable names the value
 * may be revealed into, or `null` when env delivery is forbidden (blind-only,
 * or no binding at all). Never invents a fallback name from the slug.
 */
export function envDeliveryFor(entry: { egress?: unknown; metadata?: Record<string, unknown> }): string[] | null {
  const names = envBindings(entry)
  if (entry.egress !== undefined && names.length === 0) return null
  return names.length ? names : null
}
