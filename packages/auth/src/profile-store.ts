/**
 * Named auth-profile store — CRUD over `~/.agentproto/auth-profiles.json`
 * (mode 0600), generalizing `providers-store`'s single-key-per-provider file
 * (`packages/providers-store/src/index.ts:68-90`, `ProviderEntry`/
 * `ProvidersFile`) to N named `AuthProfile`s per billing endpoint, keyed by `id`.
 *
 * This is the profile-metadata store, not the credential store: entries hold
 * `credentialRef` (a pointer), never a secret, so — unlike `FileStore`
 * (`store/file-store.ts`) — this file needs no encryption. Reuses the exact
 * persistence primitives `providers-store` already established (a versioned
 * JSON file under `~/.agentproto/`, `node:fs/promises`, mode 0600) rather
 * than inventing a new format, just relocated to `@agentproto/auth` — the
 * correct home for named profiles per SPEC §1c (`providers.json` is the
 * degenerate one-key-per-provider case this generalizes).
 *
 * Nothing read from the file is ever dropped: an entry this version cannot read
 * is skipped with a warning and written back as it was, a file it cannot read at
 * all is never rewritten, and writes replace the file by rename. Messages name
 * profiles and fields, never their content.
 */

import { createHash, randomUUID } from "node:crypto"
import { mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, resolve } from "node:path"
import { z } from "zod"
import { AuthProfileValidationError } from "./profile-errors.js"
import type { SlotUser } from "./profile-provision.js"
import type { AuthMethod, AuthProfile } from "./profile-types.js"
import { migrateLegacySubaccountProfile } from "./subaccounts.js"

const authMethodSchema = z.enum(["oauth-bearer", "api-key"]) satisfies z.ZodType<AuthMethod>

/** Version-1 on-disk shape. Keep `vendor` here permanently for compatibility:
 * callers only ever see the unambiguous in-memory `endpoint` field. */
const modelCurationSchema = z.object({
  mode: z.enum(["all", "allow"]),
  ids: z.array(z.string()),
})

export const costBudgetSchema = z.object({
  maxCostUsd: z.number(),
  window: z.string(),
  scope: z.enum(["session", "profile"]),
})

const subaccountPinSchema = z.object({
  kind: z.string(),
  id: z.string(),
  name: z.string().optional(),
})

const authProfileSchema = z.object({
  id: z.string(),
  vendor: z.string(),
  method: authMethodSchema,
  credentialRef: z.string().optional(),
  replacedCopyRef: z.string().optional(),
  source: z.string().optional(),
  subaccount: subaccountPinSchema.optional(),
  codexHome: z.string().optional(),
  // Additional billing routes this one credential also serves (beyond
  // `vendor`/endpoint). Validated syntactically only — the auth package is
  // deliberately decoupled from the route vocabulary, so an unknown route
  // simply never matches at the eligibility predicate.
  routes: z.array(z.string()).optional(),
  label: z.string().optional(),
  // Additive, back-compat fields — an entry that predates them parses
  // unchanged (both optional), and `endpoint` still shadows the on-disk
  // `vendor` alias below.
  disabled: z.boolean().optional(),
  models: modelCurationSchema.optional(),
  costBudget: costBudgetSchema.optional(),
  origin: z.string().optional(),
}).transform(({ vendor, ...profile }): AuthProfile => ({ ...profile, endpoint: vendor }))

export interface AuthProfilesFile {
  version: 1
  profiles: Record<string, AuthProfile>
}

const envelopeSchema = z
  .object({ version: z.literal(1), profiles: z.record(z.string(), z.unknown()) })
  .passthrough()

type StoredFile =
  | { ok: true; envelope: z.infer<typeof envelopeSchema> }
  | { ok: false; reason: string; body?: string }

const warned = new Set<string>()

function warnOnce(message: string): void {
  if (warned.has(message)) return
  warned.add(message)
  console.warn(`[auth-profiles] ${message}`)
}

export function authProfilesPath(): string {
  return resolve(process.env.AGENTPROTO_HOME || resolve(homedir(), ".agentproto"), "auth-profiles.json")
}

async function readStoredFile(): Promise<StoredFile> {
  let body: string
  try {
    body = await readFile(authProfilesPath(), "utf8")
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === "ENOENT") return { ok: true, envelope: { version: 1, profiles: {} } }
    return { ok: false, reason: `it cannot be opened (${code})` }
  }
  let json: unknown
  try {
    json = JSON.parse(body)
  } catch {
    // The parser's message quotes the file: keep it out.
    return { ok: false, reason: "it is not valid JSON", body }
  }
  const envelope = envelopeSchema.safeParse(json)
  if (!envelope.success) return { ok: false, reason: "it is not a version 1 profile file", body }
  return { ok: true, envelope: envelope.data }
}

export async function loadAuthProfiles(): Promise<AuthProfilesFile> {
  const stored = await readStoredFile()
  const profiles: [string, AuthProfile][] = []
  if (!stored.ok) {
    warnOnce(`${authProfilesPath()}: no profile loaded, ${stored.reason}. The file is left as it is.`)
    return { version: 1, profiles: {} }
  }
  for (const [id, raw] of Object.entries(stored.envelope.profiles)) {
    const parsed = authProfileSchema.safeParse(raw)
    if (parsed.success) {
      profiles.push([id, parsed.data])
      continue
    }
    const fields = [...new Set(parsed.error.issues.map(i => i.path.join(".") || "entry"))].join(", ")
    warnOnce(`${authProfilesPath()}: ignoring profile "${id}", invalid ${fields}. It is kept in the file.`)
  }
  return { version: 1, profiles: Object.fromEntries(profiles) }
}

/** The credential slots that entries `loadAuthProfiles` skips still point at. */
export async function unreadableSlotUsers(): Promise<SlotUser[]> {
  const stored = await readStoredFile()
  if (!stored.ok) return []
  return Object.entries(stored.envelope.profiles).flatMap(([id, raw]) => {
    if (authProfileSchema.safeParse(raw).success) return []
    const entry = Object(raw) as Record<string, unknown>
    return [entry.credentialRef, entry.replacedCopyRef]
      .filter((ref): ref is string => typeof ref === "string")
      .map(credentialRef => ({ id, credentialRef }))
  })
}

/** The file as it is on disk, for a change. Refuses one that cannot be read. */
async function openForWrite(): Promise<z.infer<typeof envelopeSchema>> {
  const stored = await readStoredFile()
  if (stored.ok) return stored.envelope
  const path = authProfilesPath()
  let copied = ""
  if (stored.body !== undefined) {
    const copy = `${path}.unreadable-${createHash("sha256").update(stored.body).digest("hex").slice(0, 12)}`
    await writeFile(copy, stored.body, { flag: "wx", mode: 0o600 }).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== "EEXIST") throw err
    })
    copied = ` A copy is at ${copy}.`
  }
  throw new AuthProfileValidationError(
    `${path} was left untouched: ${stored.reason}.${copied} Fix or move the file, then retry.`,
  )
}

async function writeEnvelope(envelope: z.infer<typeof envelopeSchema>): Promise<void> {
  const path = authProfilesPath()
  await mkdir(dirname(path), { recursive: true })
  // A linked file stays a link: replace what it points at.
  const target = await realpath(path).catch(() => path)
  const temp = `${target}.${randomUUID()}.tmp`
  try {
    // mode 0600 so other local users can't read the profile metadata.
    await writeFile(temp, JSON.stringify(envelope, null, 2) + "\n", { flag: "wx", mode: 0o600 })
    await rename(temp, target)
  } catch (err) {
    await rm(temp, { force: true })
    throw err
  }
}

/** List all profiles, optionally filtered to one billing endpoint. */
export async function listAuthProfiles(endpoint?: string): Promise<AuthProfile[]> {
  const file = await loadAuthProfiles()
  const all = Object.values(file.profiles).map(migrateLegacySubaccountProfile)
  return endpoint === undefined ? all : all.filter(p => p.endpoint === endpoint)
}

/** Look up a single profile by id, or undefined if none exists. */
export async function getAuthProfile(id: string): Promise<AuthProfile | undefined> {
  const file = await loadAuthProfiles()
  const profile = file.profiles[id]
  return profile ? migrateLegacySubaccountProfile(profile) : undefined
}

/** Add (or replace) a profile, keyed by its `id`. An entry this version cannot
 *  read is not replaced. */
export async function addAuthProfile(profile: AuthProfile): Promise<void> {
  const envelope = await openForWrite()
  const { id, endpoint, ...rest } = profile
  if (Object.hasOwn(envelope.profiles, id) && !authProfileSchema.safeParse(envelope.profiles[id]).success) {
    throw new AuthProfileValidationError(
      `profile "${id}" exists but cannot be read; fix or remove its entry in ${authProfilesPath()}`,
    )
  }
  await writeEnvelope({
    ...envelope,
    profiles: { ...envelope.profiles, [id]: { id, ...rest, vendor: endpoint } },
  })
}

/** Remove a profile by id, readable or not. Returns true if it existed. */
export async function removeAuthProfile(id: string): Promise<boolean> {
  const envelope = await openForWrite()
  if (!Object.hasOwn(envelope.profiles, id)) return false
  const { [id]: _removed, ...profiles } = envelope.profiles
  await writeEnvelope({ ...envelope, profiles })
  return true
}
