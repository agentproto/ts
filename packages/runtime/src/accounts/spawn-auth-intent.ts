/**
 * Normalizes a caller's auth-profile INTENT before a spawn resolves billing.
 *
 * `access.profileRef` is the ONE field that selects a billing profile. Some
 * callers guessed `auth.profile` / `auth.profileRef` instead; the `auth` block
 * is otherwise a credential block (mode/token/apiKey/...), and its schema
 * tolerates unknown keys, so such a key would otherwise be kept and silently
 * ignored — the spawn then falls back to a default billing profile. That silent
 * fallback is the bug this module closes.
 *
 * The two `auth` spellings are folded into `access.profileRef` (an explicit,
 * deprecated alias, with a warning), any OTHER unknown `auth` key is reported
 * and dropped, and a request that pins two DIFFERENT profiles is refused so a
 * typo can never bill an unintended account.
 *
 * The credential half of `auth` is held to the same rule: once a profile pays
 * for the spawn, a credential or mode the request named in `auth` is refused
 * (`authProfileConflict`), not dropped. Messages name fields and profile ids,
 * never a credential value.
 */

/** The subset of a spawn's `access` block this module reads or rewrites. */
export interface SpawnAccessIntent {
  profileRef?: string
  profileRefs?: string[]
  delegateProfileRefs?: string[]
}

/** The keys `auth` actually carries (the credential block in
 *  `DefaultsAdapterAuthConfig`). `profile`/`profileRef` are NOT credential
 *  keys: they are handled separately as the deprecated profile alias. */
export const AUTH_CREDENTIAL_KEYS: readonly string[] = [
  "mode",
  "token",
  "source",
  "apiKey",
  "provider",
  "credentialEnv",
  "extraEnv",
  "isolateDataHome",
  "loginFile",
]

/** The keys `access` carries. */
const ACCESS_KEYS: readonly string[] = ["profileRef", "profileRefs", "delegateProfileRefs"]

/** The `auth` keys that name a credential, by value or by host source. */
const AUTH_CREDENTIAL_SELECTORS = ["token", "apiKey", "source"] as const

const AUTH_PROFILE_ALIAS_KEYS = ["profile", "profileRef"] as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** The `auth` keys this module does not recognize — excluding the credential
 *  keys and the deprecated profile aliases. Used to warn on the HTTP spawn
 *  route, which drops unknown `auth` keys before the spawn core sees them. */
export function unknownAuthKeys(auth: unknown): string[] {
  if (!isRecord(auth)) return []
  return Object.keys(auth).filter(
    key =>
      !AUTH_CREDENTIAL_KEYS.includes(key) &&
      !(AUTH_PROFILE_ALIAS_KEYS as readonly string[]).includes(key),
  )
}

/** The `access` keys no spawn reads (`access.profile`, say). */
export function unknownAccessKeys(access: unknown): string[] {
  return isRecord(access) ? Object.keys(access).filter(key => !ACCESS_KEYS.includes(key)) : []
}

function isSet(value: unknown): boolean {
  return typeof value === "string" && value.length > 0
}

/** True when `auth` alone decides what is billed: a mode and the secret VALUE
 *  for that mode. Such a request outranks a default preset's profile. `source`
 *  never qualifies: it names a credential held by the host, so letting it
 *  outrank a profile would let a caller step off the account it was given. */
export function isCompleteExplicitCredential(auth: unknown): boolean {
  if (!isRecord(auth) || isSet(auth.source)) return false
  return (
    (auth.mode === "api-key" && isSet(auth.apiKey)) ||
    (auth.mode === "subscription" && isSet(auth.token))
  )
}

/**
 * Why the request's `auth` block cannot stand next to the profile that pays
 * for the spawn, or undefined when it can. `method` is the resolved profile's
 * method; leave it out to check the credential keys before resolving.
 */
export function authProfileConflict(
  auth: unknown,
  profile: { refs: readonly string[]; requested: boolean; method?: "oauth-bearer" | "api-key" },
): string | undefined {
  if (!isRecord(auth)) return undefined
  const paidBy =
    `profile ${profile.refs.map(ref => `"${ref}"`).join(", ")}` +
    (profile.requested ? "" : " (from a preset, not from this request)")
  const selectors = AUTH_CREDENTIAL_SELECTORS.filter(key => isSet(auth[key]))
  if (selectors.length > 0) {
    return (
      `${selectors.map(key => `\`auth.${key}\``).join(", ")} would be ignored: this spawn bills ` +
      `${paidBy}. To choose a profile pass only \`access.profileRef\`` +
      (profile.requested
        ? "; to bill an explicit credential drop `access`."
        : isCompleteExplicitCredential(auth)
          ? "; to bill an explicit credential drop the preset."
          : "; to bill an explicit credential pass `auth.mode` with the matching `auth.token` or " +
            "`auth.apiKey`, and no `auth.source`.")
    )
  }
  if (profile.method === undefined || (auth.mode !== "subscription" && auth.mode !== "api-key")) return undefined
  const profileMode = profile.method === "api-key" ? "api-key" : "subscription"
  if (auth.mode === profileMode) return undefined
  return (
    `\`auth.mode\` asks for "${auth.mode}" but this spawn bills ${paidBy}, which is ` +
    `"${profileMode}". Name a matching profile in \`access.profileRef\`, or drop \`auth.mode\`.`
  )
}

/** A notice for the `auth` settings a profile replaces, or undefined. */
export function authSettingsIgnoredByProfile(auth: unknown, profileRef: string): string | undefined {
  if (!isRecord(auth)) return undefined
  const ignored = ["provider", "credentialEnv", "extraEnv", "isolateDataHome"].filter(
    key => auth[key] !== undefined,
  )
  if (ignored.length === 0) return undefined
  return (
    `${ignored.map(key => `\`auth.${key}\``).join(", ")} ignored: billing profile "${profileRef}" ` +
    "(`access.profileRef`) supplies the credential and its settings."
  )
}

export interface SpawnAuthIntent {
  /** The `auth` block with the profile alias and unknown keys removed; absent
   *  when the caller's block was already clean (or there was none). */
  auth?: Record<string, unknown>
  /** The effective `access` block, with an `auth.profile` alias folded in
   *  and unknown keys removed; the caller's own object when it was clean. */
  access?: SpawnAccessIntent
  /** Non-fatal notices (a deprecated alias, dropped unknown keys). */
  warnings: string[]
  /** Set when the request names two different billing profiles, or an
   *  `access` block that names none it understands; the spawn must be refused
   *  rather than pick one. */
  error?: string
}

/**
 * Resolve `auth.profile` / `auth.profileRef` into `access.profileRef` and
 * report anything the `auth` block silently carried.
 *
 * Rules:
 * - `access.profileRef` absent: the alias (either spelling) becomes it, with a
 *   deprecation warning.
 * - `access.profileRef` present and equal: accepted, still warned as deprecated.
 * - `access.profileRef` present and different, or `auth.profile` and
 *   `auth.profileRef` different: refused (`error`), never silently chosen.
 * - Any other unknown `auth` key: warned about and stripped, never rejected.
 * - An unknown `access` key: warned about and stripped next to a valid one;
 *   refused when nothing else is there, since the block only names accounts.
 */
export function resolveSpawnAuthIntent(
  auth: unknown,
  access: SpawnAccessIntent | undefined,
): SpawnAuthIntent {
  const warnings: string[] = []
  const strayAccess = unknownAccessKeys(access)
  if (access !== undefined && strayAccess.length > 0) {
    const named = strayAccess.map(key => `\`access.${key}\``).join(", ")
    if (Object.keys(access).length === strayAccess.length) {
      return {
        warnings,
        error: `unknown key(s) ${named}: no billing profile was named. Use \`access.profileRef\`.`,
      }
    }
    warnings.push(`unknown key(s) ${named} ignored; \`access.profileRef\` selects the billing profile.`)
    access = Object.fromEntries(Object.entries(access).filter(([key]) => !strayAccess.includes(key)))
  }
  if (!isRecord(auth)) return { warnings, ...(access !== undefined ? { access } : {}) }

  const aliases: { key: (typeof AUTH_PROFILE_ALIAS_KEYS)[number]; value: string }[] = []
  const presentAliasKeys: string[] = []
  for (const key of AUTH_PROFILE_ALIAS_KEYS) {
    const raw = auth[key]
    if (raw === undefined) continue
    presentAliasKeys.push(key)
    if (typeof raw === "string" && raw.trim().length > 0) {
      aliases.push({ key, value: raw })
    } else {
      warnings.push(
        `\`auth.${key}\` was ignored: expected a non-empty auth-profile id string. ` +
          "Use `access.profileRef` to select a billing profile.",
      )
    }
  }

  if (new Set(aliases.map(a => a.value)).size > 1) {
    return {
      warnings,
      error:
        "`auth.profile` and `auth.profileRef` name different billing profiles — pass only one " +
        "of them, or use `access.profileRef`.",
    }
  }

  const alias = aliases[0]
  let nextAccess = access
  if (alias !== undefined) {
    if (access?.profileRef !== undefined && access.profileRef !== alias.value) {
      return {
        warnings,
        error:
          `\`access.profileRef\` ("${access.profileRef}") and \`auth.${alias.key}\` ` +
          `("${alias.value}") name different billing profiles — pass only \`access.profileRef\`.`,
      }
    }
    // An ordered `profileRefs` list outranks a single `profileRef` in the
    // resolver, so folding a single alias next to it would bill the list
    // while the warning claimed the alias was applied. Refuse instead.
    if (access?.profileRef === undefined && (access?.profileRefs?.length ?? 0) > 0) {
      return {
        warnings,
        error:
          `\`access.profileRefs\` is an ordered list and \`auth.${alias.key}\` names a ` +
          "single billing profile — put the profile in `access.profileRefs`, or drop the alias.",
      }
    }
    if (access?.profileRef === undefined) {
      nextAccess = { ...(access ?? {}), profileRef: alias.value }
    }
    warnings.push(
      `\`auth.${alias.key}\` is a deprecated alias for \`access.profileRef\` — ` +
        `billing profile "${alias.value}" applied. Use \`access.profileRef\` instead.`,
    )
  }

  const unknown = unknownAuthKeys(auth)
  if (unknown.length > 0) {
    warnings.push(
      `unknown \`auth\` key(s) ignored: ${unknown.map(key => `\`${key}\``).join(", ")}. ` +
        "The `auth` block carries credential settings only; use `access.profileRef` to select " +
        "a billing profile.",
    )
  }

  // Strip every alias key (valid or malformed) and unknown keys so none
  // reaches an adapter as if it were a credential setting. Keep the caller's
  // object identity when clean.
  if (presentAliasKeys.length === 0 && unknown.length === 0) {
    return { warnings, ...(access !== undefined ? { access } : {}) }
  }
  const nextAuth = { ...auth }
  for (const key of presentAliasKeys) delete nextAuth[key]
  for (const key of unknown) delete nextAuth[key]
  return {
    auth: nextAuth,
    ...(nextAccess !== undefined ? { access: nextAccess } : {}),
    warnings,
  }
}
