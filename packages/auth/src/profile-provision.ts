/**
 * Auth-profile provisioning — the create/delete flow the store CRUD
 * (`profile-store.ts`) deliberately leaves out.
 *
 * `profile-store.ts` writes only profile *metadata* (`credentialRef`, a
 * pointer). Provisioning is the two-sided operation nobody else owned: write
 * the *secret* to the credential store at a derived slot, THEN record the
 * metadata pointing at it — and, on delete, tear both down together. This is
 * the single place that knows the `agentproto.auth.<vendor>[.<qualifier>]`
 * keychain-slot convention (matching the entries seeded by hand in
 * `~/.agentproto/auth-profiles.json`).
 *
 * The secret is INPUT-only. It is written to the `CredentialStore` and never
 * echoed back: `createAuthProfile` returns non-secret metadata plus a
 * one-way `fingerprint` (same "fingerprint, don't echo" discipline as
 * `broker.ts` / `KeychainStore`), so a caller can confirm *which* credential
 * landed without ever seeing it.
 *
 * Dependency-injected (`ProfileProvisionDeps`) so it's unit-testable against
 * a `MemoryStore` + an in-memory profile map, with no keychain or filesystem.
 */

import { createHash } from "node:crypto"
import type {
  AuthMethod,
  AuthProfile,
  CostBudget,
  ModelCuration,
  SubaccountPin,
} from "./profile-types.js"
import { AuthProfileValidationError } from "./profile-errors.js"
import { costBudgetSchema } from "./profile-store.js"

export { AuthProfileValidationError }
import {
  findSubaccountProvider,
  migrateLegacySubaccountProfile,
  SUBACCOUNT_KIND_RE,
} from "./subaccounts.js"
import { isLinkedCredentialRef, linkedRefServes } from "./store/linked-ref.js"
import { profileSlot, type CredentialStore } from "./store/types.js"

/** Input to {@link createAuthProfile}. `credential` is the raw secret — it is
 *  written to the store and NEVER returned. Exactly one of `credential` /
 *  `source` must be given for an `oauth-bearer` profile; `api-key` requires
 *  `credential`, except for a `source` owned by a registered sub-account
 *  provider (an account resolved at spawn, pinned to a `subaccount`). */
export interface CreateAuthProfileInput {
  /** Stable id, unique across all profiles. */
  id: string
  /** Billing endpoint / vendor this credential authenticates against
   *  (`anthropic`, `openrouter`, `moonshot`, …). */
  endpoint: string
  /** How this profile authenticates. */
  method: AuthMethod
  /** The raw secret (a subscription OAuth bearer, an API key). INPUT-ONLY.
   *  Mutually exclusive with `source`. */
  credential?: string
  /** Self-refreshing credential source (`oauth-bearer` only, e.g.
   *  `"claude-code-oauth"`) — the profile stores no secret; the credential is
   *  resolved fresh at spawn time instead. Mutually exclusive with
   *  `credential`. */
  source?: string
  /** Pin one sub-account (org / workspace / project) of the account — the
   *  `credential` or the `source`. See `subaccounts.ts`. */
  subaccount?: SubaccountPin
  /** Codex login home for a `source: "codex"` profile (absolute or `~/…`). */
  codexHome?: string
  /** Optional human-readable name. */
  label?: string
  /** Optional explicit credential-store slot. Omitted ⇒ derived from
   *  `endpoint` + `method` (see {@link deriveCredentialRef}). Ignored for a
   *  source-backed profile (nothing is written to the credential store). */
  credentialRef?: string
  /** Replace a credential already stored at the slot. Off by default: a create
   *  that finds the slot occupied fails instead of overwriting it. */
  overwriteExisting?: boolean
  /** `api-key` only: a linked ref (`hermesConfigRef(…)`) to a key another tool
   *  owns. Nothing is written to the credential store. Mutually exclusive with
   *  `credential` / `source` / `credentialRef`. Set by the import flow only. */
  linkedRef?: string
  /** Optional provenance — where the credential was imported from (a WS6
   *  discovery origin). Stamped verbatim on the created profile; purely
   *  informational. */
  origin?: string
  /** Additional billing routes this ONE credential also serves, beyond
   *  `endpoint` (e.g. `["opencode-go"]` for a key billed on both the
   *  `opencode-go` and `opencode` routes). See `AuthProfile.routes`. */
  routes?: string[]
}

/** The non-secret result of a create — safe to log, return over the wire, or
 *  render in a UI. Carries a fingerprint, never the credential. */
export interface CreatedAuthProfile {
  id: string
  endpoint: string
  method: AuthMethod
  /** Set for a credential-backed profile; absent for a source-backed one. */
  credentialRef?: string
  /** Set for a source-backed profile; absent for a credential-backed one. */
  source?: string
  /** The pinned sub-account, when the profile has one. */
  subaccount?: SubaccountPin
  /** The Codex login home, when the profile has one. */
  codexHome?: string
  label?: string
  /** Provenance stamped at import time, when given. */
  origin?: string
  /** Additional billing routes the created profile serves beyond `endpoint`. */
  routes?: string[]
  /** One-way fingerprint of the stored credential (sha256, truncated) — lets
   *  a caller confirm *which* secret was stored without exposing it. Absent
   *  for a source-backed profile — there is no stored secret to fingerprint. */
  fingerprint?: string
}

/** The result of a delete. `deleted` is false when no profile had that id
 *  (idempotent — the desired end state already held). */
export interface DeletedAuthProfile {
  deleted: boolean
  id: string
  /** The slot the credential lived at, when a profile was actually removed. */
  credentialRef?: string
  /** Slots the profile used that still hold a secret in the shared
   *  (default-home) slot, which was left alone. */
  sharedSlotsKept?: string[]
}

/** Injectable persistence surface — production wires these to
 *  `profile-store.ts` + a `KeychainStore`; tests pass in-memory doubles. */
export interface ProfileProvisionDeps {
  /** Where secrets live (a `KeychainStore` in production). */
  store: CredentialStore
  getProfile: (id: string) => Promise<AuthProfile | undefined>
  listProfiles: () => Promise<AuthProfile[]>
  addProfile: (profile: AuthProfile) => Promise<void>
  removeProfile: (id: string) => Promise<boolean>
  /** Slots that entries `listProfiles` cannot read still point at. Their
   *  secrets are neither removed nor re-keyed. */
  unreadableSlotUsers?: () => Promise<SlotUser[]>
}

/** A profile, readable or not, and a credential slot it points at. */
export interface SlotUser {
  id: string
  credentialRef?: string
}

async function slotUsers(deps: ProfileProvisionDeps): Promise<SlotUser[]> {
  return [...(await deps.listProfiles()), ...((await deps.unreadableSlotUsers?.()) ?? [])]
}

const AUTH_METHODS: readonly AuthMethod[] = ["oauth-bearer", "api-key"]

/** ids and endpoints become keychain-slot / filename fragments, so keep them
 *  to a conservative, injection-safe charset. */
const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

/** Normalized, validated create input — every field trimmed and checked.
 *  Exactly one of `credential` / `source` is present. */
export interface ValidatedCreateInput {
  id: string
  endpoint: string
  method: AuthMethod
  credential?: string
  source?: string
  subaccount?: SubaccountPin
  codexHome?: string
  label?: string
  credentialRef?: string
  linkedRef?: string
  origin?: string
  routes?: string[]
}

/**
 * Validate + normalize raw create input. Pure — no I/O. Throws
 * {@link AuthProfileValidationError} with a specific message on the first
 * problem it finds, so the surface layer can surface a clear 400.
 */
export function validateCreateInput(input: CreateAuthProfileInput): ValidatedCreateInput {
  const id = (input.id ?? "").trim()
  if (!id) throw new AuthProfileValidationError("id is required")
  if (!SLUG_RE.test(id)) {
    throw new AuthProfileValidationError(
      `id "${id}" is invalid — use letters, digits, ".", "_" or "-", ` +
        `starting with a letter or digit`,
    )
  }

  const endpoint = (input.endpoint ?? "").trim()
  if (!endpoint) throw new AuthProfileValidationError("endpoint is required")
  if (!SLUG_RE.test(endpoint)) {
    throw new AuthProfileValidationError(
      `endpoint "${endpoint}" is invalid — use letters, digits, ".", "_" or "-"`,
    )
  }

  const method = input.method
  if (!AUTH_METHODS.includes(method)) {
    throw new AuthProfileValidationError(
      `method must be one of ${AUTH_METHODS.join(" | ")} (got "${String(method)}")`,
    )
  }

  // Trim surrounding whitespace only — a pasted token can carry a stray
  // trailing newline, but must not be blank once trimmed.
  const credential = input.credential !== undefined ? input.credential.trim() : undefined
  const source = input.source?.trim()
  const linkedRef = input.linkedRef
  if (linkedRef !== undefined) {
    if (!linkedRefServes(linkedRef, endpoint)) {
      throw new AuthProfileValidationError(`linkedRef is not a known link to a key for "${endpoint}"`)
    }
    if (method !== "api-key" || credential || source || input.credentialRef) {
      throw new AuthProfileValidationError(
        "linkedRef is only for an api-key profile, without credential, source or credentialRef",
      )
    }
  }

  let subaccount: SubaccountPin | undefined
  if (input.subaccount !== undefined) {
    const kind = (input.subaccount.kind ?? "").trim()
    const subId = (input.subaccount.id ?? "").trim()
    const subName = input.subaccount.name?.trim()
    if (!SUBACCOUNT_KIND_RE.test(kind) || !subId) {
      throw new AuthProfileValidationError(
        `subaccount must be "<kind>:<id>" with a lowercase kind (org, workspace, project, …) and a non-empty id`,
      )
    }
    subaccount = { kind, id: subId, ...(subName ? { name: subName } : {}) }
    if (!credential && !source) {
      throw new AuthProfileValidationError(
        "a subaccount pin needs a parent account — give a credential or a source",
      )
    }
  }
  // A source-backed api-key profile is only meaningful when a sub-account
  // provider owns that source (it resolves the credential at spawn).
  const provider = source ? findSubaccountProvider({ source }) : undefined
  if (subaccount && provider && !provider.kinds.includes(subaccount.kind)) {
    throw new AuthProfileValidationError(
      `subaccount kind "${subaccount.kind}" is not supported by "${provider.id}" (supported: ${provider.kinds.join(", ")})`,
    )
  }

  if (source === "codex" && subaccount && subaccount.kind !== "workspace") {
    throw new AuthProfileValidationError(
      `a Codex profile pins a "workspace" (got kind "${subaccount.kind}")`,
    )
  }
  const codexHome = input.codexHome !== undefined ? validateCodexHome(input.codexHome, source) : undefined

  if (method === "api-key") {
    if (source) {
      if (!provider) {
        throw new AuthProfileValidationError(
          `source is only supported for oauth-bearer profiles and for accounts owned by a registered sub-account provider — api-key profiles otherwise require a credential`,
        )
      }
      if (!subaccount && provider.migrateLegacySource?.(source) === undefined) {
        throw new AuthProfileValidationError(
          `source "${source}" resolves an account with sub-accounts — pin one with a subaccount ("<kind>:<id>")`,
        )
      }
      if (credential) {
        throw new AuthProfileValidationError(
          "give either credential or source, not both — a source-backed profile stores no secret",
        )
      }
    } else if (!credential && linkedRef === undefined) {
      throw new AuthProfileValidationError("credential is required")
    }
  } else {
    if (credential && source) {
      throw new AuthProfileValidationError(
        "give either credential or source, not both — a source-backed profile stores no secret",
      )
    }
    if (!credential && !source) {
      throw new AuthProfileValidationError("credential or source is required")
    }
  }

  const label = input.label?.trim()
  const credentialRef = input.credentialRef?.trim()
  if (credentialRef !== undefined && credentialRef !== "" && !SLUG_RE.test(credentialRef)) {
    throw new AuthProfileValidationError(
      `credentialRef "${credentialRef}" is invalid — use letters, digits, ".", "_" or "-"`,
    )
  }

  const origin = input.origin?.trim()
  // Extra billing routes: trim, drop blanks, de-dupe, and check each against
  // the same SLUG_RE as `endpoint` (routes are endpoint-shaped names). The
  // auth package is decoupled from the route VOCABULARY (an unknown-but-valid
  // route simply never matches), but a malformed one is rejected up front.
  const routes = input.routes
    ? [...new Set(input.routes.map(r => r.trim()).filter(Boolean))]
    : []
  for (const route of routes) {
    if (!SLUG_RE.test(route)) {
      throw new AuthProfileValidationError(
        `route "${route}" is invalid — use letters, digits, ".", "_" or "-"`,
      )
    }
  }

  return {
    id,
    endpoint,
    method,
    ...(credential ? { credential } : {}),
    ...(source ? { source } : {}),
    ...(subaccount ? { subaccount } : {}),
    ...(codexHome ? { codexHome } : {}),
    ...(label ? { label } : {}),
    ...(credentialRef ? { credentialRef } : {}),
    ...(linkedRef !== undefined ? { linkedRef } : {}),
    ...(origin ? { origin } : {}),
    ...(routes.length ? { routes } : {}),
  }
}

/** A Codex home must be a non-blank absolute path (or `~/…`) and only makes
 *  sense on a `source: "codex"` profile. Returns the trimmed value. */
function validateCodexHome(value: string, source: string | undefined): string {
  if (source !== "codex") {
    throw new AuthProfileValidationError(`codexHome is only valid on a profile whose source is "codex"`)
  }
  const home = typeof value === "string" ? value.trim() : ""
  if (!home) throw new AuthProfileValidationError("codexHome must not be blank")
  if (!(home === "~" || home.startsWith("~/") || home.startsWith("/") || /^[A-Za-z]:[\\/]/.test(home))) {
    throw new AuthProfileValidationError(
      `codexHome must be an absolute path or start with "~/" (got "${home}")`,
    )
  }
  return home
}

/**
 * Derive the credential-store slot for a profile. Matches the convention of
 * the hand-seeded entries: `agentproto.auth.<endpoint>` for an api-key,
 * `agentproto.auth.<endpoint>.sub` for a subscription (oauth-bearer), plus an
 * optional `<qualifier>` to disambiguate a second profile on the same
 * endpoint+method. Pure.
 */
export function deriveCredentialRef(input: {
  endpoint: string
  method: AuthMethod
  qualifier?: string
}): string {
  const parts = ["agentproto", "auth", input.endpoint]
  if (input.method === "oauth-bearer") parts.push("sub")
  if (input.qualifier) parts.push(input.qualifier)
  return parts.join(".")
}

/** One-way fingerprint of a secret — sha256, first 12 hex chars. Enough to
 *  distinguish credentials by eye; not reversible. */
export function fingerprintCredential(secret: string): string {
  return createHash("sha256").update(secret, "utf8").digest("hex").slice(0, 12)
}

/** Below this length, `slice(-4)` would expose too large a fraction of the
 *  secret to be a safe "last 4" — so `last4` is withheld (never the secret).
 *  Real API keys / bearer tokens are far longer; this only guards a degenerate
 *  short value. */
const MIN_LEN_FOR_LAST4 = 8

/** Non-secret identity of a STORED credential — a one-way {@link
 *  fingerprintCredential} plus the trailing 4 characters (the standard
 *  "which key is this" affordance, like a card's last four). Neither is
 *  reversible to the secret. `last4` is omitted for a secret too short to
 *  reveal a tail safely (see {@link MIN_LEN_FOR_LAST4}) — fail closed rather
 *  than expose. */
export interface CredentialIdentity {
  fingerprint: string
  last4?: string
}

/** Compute the non-secret {@link CredentialIdentity} of a stored secret.
 *  Money-safety: returns ONLY the one-way fingerprint + a trailing tail —
 *  never the secret, and never the tail when the secret is too short to
 *  reveal one safely. */
export function credentialIdentity(secret: string): CredentialIdentity {
  return {
    fingerprint: fingerprintCredential(secret),
    ...(secret.length >= MIN_LEN_FOR_LAST4 ? { last4: secret.slice(-4) } : {}),
  }
}

/** The `StoredCredential.kind` a method maps to (mirrors `profile-types.ts`:
 *  `pat` → `api-key`, `oat` → `oauth-bearer`). */
function credentialKind(method: AuthMethod): "pat" | "oat" {
  return method === "oauth-bearer" ? "oat" : "pat"
}

/**
 * Create a profile end-to-end: validate, derive the credential slot (avoiding
 * collision with an existing profile's slot), write the secret to the store,
 * then record the metadata. Rejects a duplicate id rather than silently
 * overwriting. Returns non-secret metadata + a fingerprint; the credential is
 * never echoed back.
 */
export async function createAuthProfile(
  input: CreateAuthProfileInput,
  deps: ProfileProvisionDeps,
): Promise<CreatedAuthProfile> {
  const v = validateCreateInput(input)

  if (await deps.getProfile(v.id)) {
    throw new AuthProfileValidationError(
      `a profile with id "${v.id}" already exists — delete it first or pick another id`,
    )
  }

  // Source-backed: no secret, nothing written to the credential store.
  if (v.source !== undefined) {
    // A legacy provider-encoded source is stored in the generic shape.
    const profile = migrateLegacySubaccountProfile({
      id: v.id,
      endpoint: v.endpoint,
      method: v.method,
      source: v.source,
      ...(v.subaccount ? { subaccount: v.subaccount } : {}),
      ...(v.codexHome ? { codexHome: v.codexHome } : {}),
      ...(v.label ? { label: v.label } : {}),
      ...(v.origin ? { origin: v.origin } : {}),
      ...(v.routes ? { routes: v.routes } : {}),
    })
    await deps.addProfile(profile)
    return {
      id: profile.id,
      endpoint: profile.endpoint,
      method: profile.method,
      source: profile.source,
      ...(profile.subaccount ? { subaccount: profile.subaccount } : {}),
      ...(profile.codexHome ? { codexHome: profile.codexHome } : {}),
      ...(profile.label ? { label: profile.label } : {}),
      ...(profile.origin ? { origin: profile.origin } : {}),
      ...(profile.routes ? { routes: profile.routes } : {}),
    }
  }

  // Linked: the metadata points at the owning tool's key, nothing is copied.
  if (v.linkedRef !== undefined) {
    const profile: AuthProfile = {
      id: v.id,
      endpoint: v.endpoint,
      method: v.method,
      credentialRef: v.linkedRef,
      ...(v.label ? { label: v.label } : {}),
      ...(v.origin ? { origin: v.origin } : {}),
      ...(v.routes ? { routes: v.routes } : {}),
    }
    await deps.addProfile(profile)
    return profile
  }

  const credential = v.credential!

  const existing = await deps.listProfiles()
  const takenRefs = new Set(existing.map(p => p.credentialRef))

  let credentialRef = v.credentialRef ?? deriveCredentialRef(v)
  // If the derived slot already holds another profile's secret, qualify it
  // with the id so two profiles on the same endpoint+method don't clobber
  // each other's keychain entry.
  if (!v.credentialRef && takenRefs.has(credentialRef)) {
    credentialRef = deriveCredentialRef({ ...v, qualifier: v.id })
  }

  // Never replace a stored secret by accident: the slot may belong to a
  // profile this profile list does not know about.
  const slot = { path: credentialRef }
  const occupied = (await deps.store.has?.(slot)) === true
  if (occupied && input.overwriteExisting !== true) {
    throw new AuthProfileValidationError(
      `the credential slot "${credentialRef}" already holds a credential and was not changed — ` +
        `pick another slot with credentialRef (--credential-ref <slot>), or replace it on purpose ` +
        `with overwriteExisting (--overwrite-credential)`,
    )
  }
  await deps.store.write(slot, { value: credential, kind: credentialKind(v.method) })

  const profile: AuthProfile = {
    id: v.id,
    endpoint: v.endpoint,
    method: v.method,
    credentialRef,
    ...(v.subaccount ? { subaccount: v.subaccount } : {}),
    ...(v.label ? { label: v.label } : {}),
    ...(v.origin ? { origin: v.origin } : {}),
    ...(v.routes ? { routes: v.routes } : {}),
  }
  try {
    await deps.addProfile(profile)
  } catch (err) {
    // Do not leave the key behind: a retry would find the slot occupied. A slot
    // that was replaced on purpose is not ours to remove.
    if (!occupied) await deps.store.delete?.(slot).catch(() => {})
    throw err
  }

  return {
    id: profile.id,
    endpoint: profile.endpoint,
    method: profile.method,
    credentialRef,
    ...(v.subaccount ? { subaccount: v.subaccount } : {}),
    ...(profile.label ? { label: profile.label } : {}),
    ...(profile.origin ? { origin: profile.origin } : {}),
    ...(profile.routes ? { routes: profile.routes } : {}),
    fingerprint: fingerprintCredential(credential),
  }
}

/**
 * Replace a profile's stored SECRET, in place.
 *
 * `createAuthProfile` refuses an existing id, and delete-then-create loses
 * everything the profile carried (label, curated `models`, `routes`,
 * `disabled`, a `subaccount` pin), or drops the profile entirely when the
 * re-create fails. Rotation touches the credential slot and nothing else, so
 * the profile keeps its identity.
 *
 * Rotation is SLOT-WIDE, and therefore refuses a shared slot: two profiles can
 * legitimately point at the same `credentialRef` (see `deleteAuthProfile`),
 * and re-keying one would silently re-key the others. The caller is told which
 * profiles share it and must split them or rotate the slot deliberately.
 *
 * Other refusals, all before anything is written: an unknown id (never
 * silently created); a profile with no secret of its own (`source`-backed, or
 * linked to a key another tool owns); and an `--endpoint` the profile does not
 * serve. "Serves" means the profile's endpoint OR one of its declared `routes`,
 * so a profile billing `opencode` with `routes: ["opencode-go"]` accepts a key
 * for `opencode-go`.
 *
 * The secret is INPUT-only, exactly as in `createAuthProfile`: it is written to
 * the credential store and only its non-secret identity comes back.
 */
export interface RotateAuthProfileCredentialInput {
  id: string
  /** The raw secret. INPUT-ONLY, never echoed. */
  credential: string
  /** Guard: when given, the profile must serve this billing endpoint. */
  endpoint?: string
}

/** Every billing endpoint a profile declares: its own, plus its `routes`. A
 *  route is a provider id the same credential is allowed to bill. */
export function profileServedEndpoints(profile: AuthProfile): string[] {
  return [profile.endpoint, ...(profile.routes ?? [])]
}

/** True when `endpoint` is one of {@link profileServedEndpoints}. */
export function profileServesEndpoint(profile: AuthProfile, endpoint: string): boolean {
  return profileServedEndpoints(profile).includes(endpoint)
}

export async function rotateAuthProfileCredential(
  input: RotateAuthProfileCredentialInput,
  deps: ProfileProvisionDeps,
): Promise<CredentialIdentity> {
  const id = (input.id ?? "").trim()
  if (!id) throw new AuthProfileValidationError("id is required")
  // Trim surrounding whitespace only, as `createAuthProfile` does: a pasted
  // token can carry a stray newline, but must not be blank once trimmed.
  const credential = (input.credential ?? "").trim()
  if (!credential) throw new AuthProfileValidationError("credential is required")

  const profile = await deps.getProfile(id)
  if (!profile) {
    throw new AuthProfileValidationError(
      `no profile with id "${id}"; create it first (agentproto auth profile create ${id} <endpoint> --method api-key)`,
    )
  }
  const wantedEndpoint = input.endpoint?.trim()
  if (wantedEndpoint && !profileServesEndpoint(profile, wantedEndpoint)) {
    const served = profileServedEndpoints(profile)
      .map(e => `"${e}"`)
      .join(", ")
    throw new AuthProfileValidationError(
      `profile "${id}" serves ${served}, not "${wantedEndpoint}"; nothing was changed`,
    )
  }
  // `source` wins over `credentialRef` at spawn time (`profile-auth.ts`), so a
  // profile carrying both would report a rotation whose secret is never read.
  if (profile.source !== undefined) {
    throw new AuthProfileValidationError(
      `profile "${id}" re-resolves its credential from "${profile.source}" at every spawn; ` +
        `the secret written here would never be used. Create a profile that holds a key instead`,
    )
  }
  const ref = profile.credentialRef
  if (ref === undefined) {
    throw new AuthProfileValidationError(
      `profile "${id}" stores no secret of its own; create a profile that holds a key instead, ` +
        `leaving this one alone`,
    )
  }
  if (isLinkedCredentialRef(ref)) {
    throw new AuthProfileValidationError(
      `profile "${id}" is linked to a key another tool owns (${ref}); ` +
        `rotate it in that tool, or create a profile of its own`,
    )
  }
  // Slot-wide write: never re-key another profile behind its owner's back.
  const sharing = (await slotUsers(deps))
    .filter(p => p.id !== id && p.credentialRef === ref)
    .map(p => p.id)
  if (sharing.length > 0) {
    const names = sharing.map(o => `"${o}"`).join(", ")
    throw new AuthProfileValidationError(
      `profiles ${names} share the credential slot ${ref}; ` +
        `re-keying "${id}" would re-key them too. Split them onto their own slots first`,
    )
  }
  const kind = credentialKind(profile.method)
  await deps.store.write({ path: ref }, { value: credential, kind })
  return credentialIdentity(credential)
}

/**
 * Delete a profile and its credential. Idempotent: a missing id returns
 * `{ deleted: false }` rather than throwing. The keychain entry is removed
 * only when no OTHER profile still references the same slot — two profiles
 * can legitimately share a `credentialRef`, and dropping one must not strand
 * the other.
 */
export async function deleteAuthProfile(
  id: string,
  deps: ProfileProvisionDeps,
): Promise<DeletedAuthProfile> {
  const trimmed = (id ?? "").trim()
  if (!trimmed) throw new AuthProfileValidationError("id is required")

  const profile = await deps.getProfile(trimmed)
  if (!profile) return { deleted: false, id: trimmed }

  // The secret goes first: if that fails, the profile is still there to retry
  // with. Source-backed and linked profiles store none.
  const others = (await slotUsers(deps)).filter(p => p.id !== trimmed)
  const sharedSlotsKept: string[] = []
  for (const ref of [profile.credentialRef, profile.replacedCopyRef]) {
    if (ref === undefined || isLinkedCredentialRef(ref) || others.some(p => p.credentialRef === ref)) continue
    await deps.store.delete?.({ path: ref })
    // A secret this home never stored itself (it predates per-home slots) stays
    // where it is: the slot may belong to the default home.
    // A failing probe must not strand the profile after its secret is gone.
    if (await deps.store.heldOnlyInSharedSlot?.({ path: ref }).catch(() => false)) sharedSlotsKept.push(ref)
  }
  await deps.removeProfile(trimmed)

  return {
    deleted: true,
    id: trimmed,
    ...(sharedSlotsKept.length > 0 ? { sharedSlotsKept } : {}),
    ...(profile.credentialRef !== undefined ? { credentialRef: profile.credentialRef } : {}),
  }
}

/**
 * Turn a profile that holds its own COPY of a key into one linked to the tool
 * that owns it, keeping its id, label, curation and budget. The copy is removed
 * from the store unless another profile still uses the same slot. Refuses when
 * the owner's key is absent or differs from the copy, so a working credential
 * is never dropped.
 *
 * The copy is removed only once the link is saved and read back. Until it is
 * gone, `replacedCopyRef` remembers its slot: calling this again on a profile
 * already linked finishes the removal, or does nothing when none is pending.
 */
export async function linkAuthProfile(
  id: string,
  linkedRef: string,
  linkedValue: string | undefined,
  deps: ProfileProvisionDeps,
): Promise<LinkedAuthProfile> {
  const profile = await deps.getProfile(id)
  if (!profile) throw new AuthProfileValidationError(`no profile with id "${id}"`)
  if (!linkedRefServes(linkedRef, profile.endpoint)) {
    throw new AuthProfileValidationError(`linkedRef is not a known link to a key for "${profile.endpoint}"`)
  }
  const copyRef = profile.credentialRef
  if (copyRef === linkedRef) return removeReplacedCopy(profile, deps)
  if (profile.method !== "api-key" || copyRef === undefined) {
    throw new AuthProfileValidationError(`profile "${id}" holds no copied API key`)
  }
  if (!linkedValue) {
    throw new AuthProfileValidationError(`the key "${id}" would link to is absent; nothing was changed`)
  }
  const copy = await deps.store.read(profileSlot(copyRef))
  if (copy && copy.value !== linkedValue) {
    throw new AuthProfileValidationError(
      `the key stored for "${id}" differs from the one it would link to; nothing was changed. ` +
        `To use the other key, remove the profile and import it again`,
    )
  }

  await deps.addProfile({ ...profile, credentialRef: linkedRef, replacedCopyRef: copyRef })
  const saved = await deps.getProfile(id)
  if (saved?.credentialRef !== linkedRef || saved.replacedCopyRef !== copyRef) {
    throw new AuthProfileValidationError(`the link for "${id}" was not saved; its copy of the key was kept`)
  }
  return removeReplacedCopy(saved, deps)
}

/** A linked profile, plus the slots whose copy stays in the shared slot of the default home. */
export type LinkedAuthProfile = AuthProfile & { sharedSlotsKept?: string[] }

/** Remove the copy a linked profile no longer uses, then forget its slot. */
async function removeReplacedCopy(profile: AuthProfile, deps: ProfileProvisionDeps): Promise<LinkedAuthProfile> {
  const { replacedCopyRef: copyRef, ...linked } = profile
  if (copyRef === undefined) return profile
  if (!(await slotUsers(deps)).some(p => p.credentialRef === copyRef)) {
    try {
      await deps.store.delete?.({ path: copyRef })
      if (await deps.store.read({ path: copyRef })) throw new Error("it is still there")
    } catch (err) {
      throw new AuthProfileValidationError(
        `"${profile.id}" is now linked, but its old copy of the key could not be removed from the key store ` +
          `(${err instanceof Error ? err.message : String(err)}). Run the same command again to finish`,
      )
    }
  }
  await deps.addProfile(linked)
  // A copy only the shared slot holds is not this home's to remove: say it stays.
  const shared = await deps.store.heldOnlyInSharedSlot?.({ path: copyRef }).catch(() => false)
  return shared ? { ...linked, sharedSlotsKept: [copyRef] } : linked
}

/**
 * Enable or disable a whole profile (WS2). Metadata-only — never touches the
 * credential store. Enabling CLEARS the `disabled` field entirely rather than
 * writing `disabled: false`, so a re-enabled profile is byte-identical on
 * disk to one that was never disabled (the ABSENT-means-enabled invariant).
 * Throws {@link AuthProfileValidationError} for an unknown id so a host can map
 * it to a 404/400. Returns the updated (non-secret) profile.
 */
export async function setAuthProfileEnabled(
  id: string,
  enabled: boolean,
  deps: ProfileProvisionDeps,
): Promise<AuthProfile> {
  const trimmed = (id ?? "").trim()
  if (!trimmed) throw new AuthProfileValidationError("id is required")

  const profile = await deps.getProfile(trimmed)
  if (!profile) {
    throw new AuthProfileValidationError(`no profile with id "${trimmed}"`)
  }

  // Rebuild WITHOUT `disabled`, then re-add it only when disabling — keeps the
  // enabled state absent-by-default.
  const { disabled: _drop, ...rest } = profile
  const updated: AuthProfile = enabled ? { ...rest } : { ...rest, disabled: true }
  await deps.addProfile(updated)
  return updated
}

/**
 * Set a profile's per-model curation allowlist (WS3). Metadata-only. `mode:
 * "all"` CLEARS the `models` field entirely (curation off ⇒ absent, the
 * byte-identical "services everything" default), so only a genuine `mode:
 * "allow"` persists a `models` object. `ids` are trimmed, de-duped, and
 * blanks dropped. Throws {@link AuthProfileValidationError} for an unknown id.
 * Returns the updated (non-secret) profile.
 */
export async function setAuthProfileModels(
  id: string,
  curation: ModelCuration,
  deps: ProfileProvisionDeps,
): Promise<AuthProfile> {
  const trimmed = (id ?? "").trim()
  if (!trimmed) throw new AuthProfileValidationError("id is required")
  if (curation.mode !== "all" && curation.mode !== "allow") {
    throw new AuthProfileValidationError(
      `models.mode must be "all" or "allow" (got "${String(curation.mode)}")`,
    )
  }

  const profile = await deps.getProfile(trimmed)
  if (!profile) {
    throw new AuthProfileValidationError(`no profile with id "${trimmed}"`)
  }

  const { models: _drop, ...rest } = profile
  if (curation.mode === "all") {
    // "all" == absent — drop the field so the on-disk shape stays byte-
    // identical to a never-curated profile.
    const updated: AuthProfile = { ...rest }
    await deps.addProfile(updated)
    return updated
  }

  const ids = [...new Set((curation.ids ?? []).map(s => s.trim()).filter(Boolean))]
  const updated: AuthProfile = { ...rest, models: { mode: "allow", ids } }
  await deps.addProfile(updated)
  return updated
}

/** Above this length a label is almost certainly a paste gone wrong rather
 *  than a deliberate name — reject rather than silently truncate. */
const MAX_LABEL_LENGTH = 200

/** Patch input for {@link updateAuthProfile}. Each field is tri-state:
 *  ABSENT leaves the current value untouched, `null` clears it, and a
 *  concrete value replaces it. At least one of `label` / `costBudget` must
 *  be present (absent from both is a no-op input, rejected rather than
 *  silently doing nothing). */
export interface UpdateAuthProfileInput {
  /** New display label, or `null` to clear it. */
  label?: string | null
  /** New windowed spend cap, or `null` to clear it. */
  costBudget?: CostBudget | null
  /** New Codex login home (`source: "codex"` profiles only), or `null` to clear. */
  codexHome?: string | null
}

/**
 * Update a profile's `label` and/or `costBudget` (WS-G5) — the two fields
 * `profile-store.ts`'s schema already carries but never had a setter for.
 * Metadata-only, mirroring {@link setAuthProfileEnabled} / {@link
 * setAuthProfileModels}: NEVER touches `credentialRef`, `source`, or the
 * credential store. `null` clears a field entirely (byte-identical to a
 * profile that never had it); ABSENT leaves the current value untouched. A
 * given `label` is trimmed and rejected if it becomes empty or exceeds
 * {@link MAX_LABEL_LENGTH}; a given `costBudget` is validated against the
 * same `costBudgetSchema` the on-disk file itself is parsed with. Throws
 * {@link AuthProfileValidationError} for an unknown id, an empty patch, or a
 * field that fails validation. Returns the updated (non-secret) profile.
 */
export async function updateAuthProfile(
  id: string,
  patch: UpdateAuthProfileInput,
  deps: ProfileProvisionDeps,
): Promise<AuthProfile> {
  const trimmed = (id ?? "").trim()
  if (!trimmed) throw new AuthProfileValidationError("id is required")

  const hasLabel = Object.prototype.hasOwnProperty.call(patch, "label")
  const hasCostBudget = Object.prototype.hasOwnProperty.call(patch, "costBudget")
  const hasCodexHome = Object.prototype.hasOwnProperty.call(patch, "codexHome")
  if (!hasLabel && !hasCostBudget && !hasCodexHome) {
    throw new AuthProfileValidationError(
      "at least one of label or costBudget (or codexHome on a codex profile) is required",
    )
  }

  let nextLabel: string | undefined
  if (hasLabel && patch.label !== null) {
    // patch is caller-declared as UpdateAuthProfileInput, but an HTTP body
    // reaches here with no such guarantee — validate the runtime type
    // before .trim() rather than let a non-string throw a raw TypeError.
    if (typeof patch.label !== "string") {
      throw new AuthProfileValidationError("label must be a string or null")
    }
    nextLabel = patch.label.trim()
    if (!nextLabel) {
      throw new AuthProfileValidationError("label must not be blank; pass null to clear it")
    }
    if (nextLabel.length > MAX_LABEL_LENGTH) {
      throw new AuthProfileValidationError(
        `label must be at most ${MAX_LABEL_LENGTH} characters`,
      )
    }
  }

  let nextCostBudget: CostBudget | undefined
  if (hasCostBudget && patch.costBudget !== null) {
    const parsed = costBudgetSchema.safeParse(patch.costBudget)
    if (!parsed.success) {
      throw new AuthProfileValidationError(
        `costBudget is invalid: ${parsed.error.issues.map(i => i.message).join(", ")}`,
      )
    }
    nextCostBudget = parsed.data
  }

  const profile = await deps.getProfile(trimmed)
  if (!profile) {
    throw new AuthProfileValidationError(`no profile with id "${trimmed}"`)
  }

  let nextCodexHome: string | undefined
  if (hasCodexHome && patch.codexHome !== null) {
    nextCodexHome = validateCodexHome(patch.codexHome as string, profile.source)
  }

  const { label: _dropLabel, costBudget: _dropCostBudget, codexHome: _dropCodexHome, ...rest } = profile
  const updated: AuthProfile = { ...rest }
  if (hasCodexHome) {
    if (nextCodexHome !== undefined) updated.codexHome = nextCodexHome
  } else if (profile.codexHome !== undefined) {
    updated.codexHome = profile.codexHome
  }
  if (hasLabel) {
    if (nextLabel !== undefined) updated.label = nextLabel
  } else if (profile.label !== undefined) {
    updated.label = profile.label
  }
  if (hasCostBudget) {
    if (nextCostBudget !== undefined) updated.costBudget = nextCostBudget
  } else if (profile.costBudget !== undefined) {
    updated.costBudget = profile.costBudget
  }

  await deps.addProfile(updated)
  return updated
}

/** The result of {@link refreshAuthProfileModels} — the updated profile plus
 *  the diff against the previous allowlist, so a caller (CLI, MCP tool) can
 *  report exactly what changed without re-diffing itself. */
export interface RefreshAuthProfileModelsResult {
  profile: AuthProfile
  /** Ids newly present in the refreshed allowlist that weren't in the old one. */
  added: string[]
  /** Ids that were in the old allowlist but have dropped out of the current
   *  catalog snapshot (e.g. a retired model). */
  removed: string[]
}

/**
 * Re-sync a `mode: "allow"` profile's `ids` against a CURRENT catalog
 * snapshot for its endpoint (WS3 follow-up — fixes curation drift). A
 * profile's allowlist is otherwise a frozen snapshot taken once at
 * create/import time: the catalog moves (new models ship, old ones retire)
 * but `ids` never does, so a profile silently stops seeing new models and
 * keeps offering retired ones. This re-runs the SAME enumeration a caller
 * would have used to build the list in the first place — "every model
 * currently known for this profile's endpoint" — against `currentIds`, so
 * `ids` tracks the live catalog instead of the day it was written.
 *
 * `currentIds` is caller-supplied (typically every id `getModelsByProvider`
 * /`buildCatalogProviderModels` reports for `profile.endpoint`) rather than
 * looked up here, keeping this package decoupled from `@agentproto/model-catalog`
 * (see {@link AuthProfile.endpoint}'s doc) and the diffing logic unit-testable
 * against a fake snapshot with no catalog wiring at all.
 *
 * Deliberately EXPLICIT and OPT-IN — a caller (CLI verb, MCP tool) invokes
 * this on one named profile; nothing calls it automatically. A profile a
 * human deliberately narrowed is therefore never touched unless that human
 * (or an operator with the same intent) explicitly asks this profile to be
 * refreshed.
 *
 * Throws {@link AuthProfileValidationError} for an unknown id, and — by
 * design — for a profile with no `mode: "allow"` curation to refresh: an
 * absent `models` field (or `mode: "all"`) already tracks the live catalog
 * on every read (see `profileAllowsModel` in `catalog-models.ts`), so
 * "refreshing" it would be a silent no-op that could mask the caller asking
 * for the wrong profile. Rejecting loudly instead surfaces that mismatch.
 */
export async function refreshAuthProfileModels(
  id: string,
  currentIds: readonly string[],
  deps: ProfileProvisionDeps,
): Promise<RefreshAuthProfileModelsResult> {
  const trimmed = (id ?? "").trim()
  if (!trimmed) throw new AuthProfileValidationError("id is required")

  const profile = await deps.getProfile(trimmed)
  if (!profile) {
    throw new AuthProfileValidationError(`no profile with id "${trimmed}"`)
  }
  if (!profile.models || profile.models.mode !== "allow") {
    throw new AuthProfileValidationError(
      `profile "${trimmed}" has no mode:"allow" curation to refresh — ` +
        `mode:"all" (or absent models) already tracks the live catalog on every read`,
    )
  }

  const nextIds = [...new Set(currentIds.map(s => s.trim()).filter(Boolean))]
  const prevIds = profile.models.ids
  const prevSet = new Set(prevIds)
  const nextSet = new Set(nextIds)
  const added = nextIds.filter(i => !prevSet.has(i))
  const removed = prevIds.filter(i => !nextSet.has(i))

  const updated: AuthProfile = { ...profile, models: { mode: "allow", ids: nextIds } }
  await deps.addProfile(updated)
  return { profile: updated, added, removed }
}
