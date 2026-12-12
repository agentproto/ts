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

export interface SpawnAuthIntent {
  /** The `auth` block with the profile alias and unknown keys removed; absent
   *  when the caller's block was already clean (or there was none). */
  auth?: Record<string, unknown>
  /** The effective `access` block, with an `auth.profile` alias folded in;
   *  absent when no alias was present (the caller's block is unchanged). */
  access?: SpawnAccessIntent
  /** Non-fatal notices (a deprecated alias, dropped unknown keys). */
  warnings: string[]
  /** Set when the request names two different billing profiles; the spawn
   *  must be refused rather than pick one. */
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
 */
export function resolveSpawnAuthIntent(
  auth: unknown,
  access: SpawnAccessIntent | undefined,
): SpawnAuthIntent {
  const warnings: string[] = []
  if (!isRecord(auth)) return { warnings }

  const aliases: { key: (typeof AUTH_PROFILE_ALIAS_KEYS)[number]; value: string }[] = []
  const presentAliasKeys: string[] = []
  for (const key of AUTH_PROFILE_ALIAS_KEYS) {
    const raw = auth[key]
    if (raw === undefined) continue
    presentAliasKeys.push(key)
    if (typeof raw === "string" && raw.trim().length > 0) {
      aliases.push({ key, value: raw })
    } else {
      warnings.push(`\`auth.${key}\` was ignored: expected a non-empty auth-profile id string.`)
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
