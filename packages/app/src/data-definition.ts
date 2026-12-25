/**
 * AIP-53 `data` block + its DATA.md dictionary.
 *
 * The `data` block declares what an app's durable data looks like; it never
 * places it. `dictionary` names the DATA.md file in the code dir (default
 * `.agentproto/DATA.md`), `seed` a folder copied into the data dir at first
 * initialization, `config` the example/real config-file pair and `enforce`
 * how strictly `app_data_write` checks paths against the dictionary.
 *
 * DATA.md itself is markdown whose frontmatter carries one key, `entries`,
 * one line per top-level entry of the data plane:
 *
 *   ---
 *   entries:
 *     - { path: dossiers/, durability: durable }
 *     - { path: cache/,    durability: cache }
 *     - { path: keys/,     durability: secret }
 *   ---
 *
 * `durability` is `durable`, `cache` or `secret`. Matching is by TOP-LEVEL
 * segment: the trailing slash on an entry is notation, not data, and a
 * concrete path matches the entry whose stripped value equals the path or
 * its first segment. The rest of DATA.md is free prose a host never
 * validates.
 */

import { declaredDataError } from "./data-bindings.js"
import { readFrontMatter } from "@agentproto/manifest/front-matter"

/** Default DATA.md path, relative to the app dir. Kept in the code dir so
 *  it stays versioned with the app. */
export const DEFAULT_DATA_DICTIONARY_PATH = ".agentproto/DATA.md"

export const APP_DATA_DURABILITIES = ["durable", "cache", "secret"] as const
export type AppDataDurability = (typeof APP_DATA_DURABILITIES)[number]

export const APP_DATA_ENFORCEMENTS = ["warn", "strict"] as const
export type AppDataEnforcement = (typeof APP_DATA_ENFORCEMENTS)[number]

/** One top-level entry of the data plane. `path` has its trailing slash
 *  stripped (notation, not data); `durability` decides retention and
 *  whether an agent may read it. */
export interface AppDataEntry {
  readonly path: string
  readonly durability: AppDataDurability
}

/** The parsed DATA.md `entries` header. */
export interface AppDataDictionary {
  readonly entries: readonly AppDataEntry[]
}

export type ParseDataDictionaryResult =
  | { readonly ok: true; readonly dictionary: AppDataDictionary }
  | { readonly ok: false; readonly error: string }

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v)
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.trim() !== ""
}

/** Strip the trailing slash notation from an entry path. */
export function normalizeDataEntryPath(path: string): string {
  return path.replace(/\/+$/, "")
}

function isRelativeDataPath(v: unknown): v is string {
  return (
    isNonEmptyString(v) &&
    !v.startsWith("/") &&
    !v.split(/[/\\]/).includes("..")
  )
}

/**
 * Validate the shape of a `data` block (as it appears in APP.md frontmatter
 * or in a `defineApp({ data })` call). Returns a human-readable error, or
 * `undefined` when the block is well-formed. Shared by the loader and
 * `defineApp` so a hand-edited APP.md and a TS authoring call fail alike.
 */
export function dataDefinitionError(raw: unknown): string | undefined {
  if (raw === undefined) return undefined
  if (!isRecord(raw)) return "'data' must be an object when present."
  for (const key of Object.keys(raw)) {
    if (!["dir", "dictionary", "config", "seed", "enforce", "types", "binds"].includes(key)) {
      return `'data.${key}' is not a supported field.`
    }
  }
  if (raw.dir !== undefined && !isNonEmptyString(raw.dir)) {
    return "'data.dir' must be a non-empty string when present."
  }
  if (raw.dictionary !== undefined && !isRelativeDataPath(raw.dictionary)) {
    return "'data.dictionary' must be a non-empty app-relative path without '..'."
  }
  if (raw.seed !== undefined && !isRelativeDataPath(raw.seed)) {
    return "'data.seed' must be a non-empty app-relative path without '..'."
  }
  if (raw.enforce !== undefined && !APP_DATA_ENFORCEMENTS.includes(raw.enforce as AppDataEnforcement)) {
    return `'data.enforce' must be 'warn' or 'strict', got ${JSON.stringify(raw.enforce)}.`
  }
  if (raw.config !== undefined) {
    if (!isRecord(raw.config)) {
      return "'data.config' must be an object { example, file } when present."
    }
    for (const key of Object.keys(raw.config)) {
      if (key !== "example" && key !== "file") {
        return `'data.config.${key}' is not a supported field.`
      }
    }
    if (!isRelativeDataPath(raw.config.example)) {
      return "'data.config.example' must be a non-empty app-relative path without '..'."
    }
    if (!isRelativeDataPath(raw.config.file)) {
      return "'data.config.file' must be a non-empty app-relative path without '..'."
    }
  }
  return declaredDataError(raw)
}

/** The DATA.md path a `data` block points at, relative to the app dir. */
export function dataDictionaryPath(data: { readonly dictionary?: string } | undefined): string {
  return data?.dictionary ?? DEFAULT_DATA_DICTIONARY_PATH
}

/** The enforcement mode a `data` block declares (`warn` by default). */
export function dataEnforcement(data: { readonly enforce?: AppDataEnforcement } | undefined): AppDataEnforcement {
  return data?.enforce ?? "warn"
}

/**
 * Parse a DATA.md file. The frontmatter MUST carry an `entries` array; a
 * file without one (or with a malformed entry) is not a readable dictionary.
 */
export function parseDataDictionary(source: string): ParseDataDictionaryResult {
  let frontmatter: unknown
  try {
    frontmatter = readFrontMatter(source).data
  } catch (err) {
    return { ok: false, error: `DATA.md frontmatter could not be parsed: ${err instanceof Error ? err.message : String(err)}` }
  }
  if (!isRecord(frontmatter)) {
    return { ok: false, error: "DATA.md frontmatter must be an object with an 'entries' array." }
  }
  const entries = frontmatter.entries
  if (!Array.isArray(entries)) {
    return { ok: false, error: "DATA.md frontmatter must carry an 'entries' array." }
  }
  const out: AppDataEntry[] = []
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]
    if (!isRecord(entry)) {
      return { ok: false, error: `DATA.md entries[${i}] must be an object { path, durability }.` }
    }
    if (!isNonEmptyString(entry.path)) {
      return { ok: false, error: `DATA.md entries[${i}].path must be a non-empty string.` }
    }
    const path = normalizeDataEntryPath(entry.path)
    if (path === "" || path.startsWith("/") || path.split(/[/\\]/).includes("..")) {
      return { ok: false, error: `DATA.md entries[${i}].path must be a top-level app-relative name.` }
    }
    // The dictionary is one line per TOP-LEVEL entry: a nested path would
    // never match (matching is by first segment), so a `secret` entry like
    // `keys/token` would silently slip past `app_data_read`. Refuse it.
    if (path.includes("/") || path.includes("\\")) {
      return {
        ok: false,
        error:
          `DATA.md entries[${i}].path '${entry.path}' must be a single top-level name, ` +
          "not a nested path (the dictionary matches by top-level segment).",
      }
    }
    if (!APP_DATA_DURABILITIES.includes(entry.durability as AppDataDurability)) {
      return {
        ok: false,
        error: `DATA.md entries[${i}].durability must be one of ${APP_DATA_DURABILITIES.join(", ")}, got ${JSON.stringify(entry.durability)}.`,
      }
    }
    out.push(Object.freeze({ path, durability: entry.durability as AppDataDurability }))
  }
  return { ok: true, dictionary: Object.freeze({ entries: Object.freeze(out) }) }
}

/** The first segment of an app-relative path, ignoring a leading `data/`
 *  legacy spelling is NOT handled here — callers pass the path as written to
 *  the tool. A trailing slash is stripped. */
export function dataTopLevelName(path: string): string {
  const normalized = path.replace(/^\.\//, "").replace(/\/+$/, "")
  const slash = normalized.search(/[/\\]/)
  return slash === -1 ? normalized : normalized.slice(0, slash)
}

/**
 * The dictionary entry a concrete app path lands in, matched by top-level
 * segment (see the module doc). `undefined` means undeclared.
 */
export function dataDictionaryEntryFor(
  dictionary: AppDataDictionary | undefined,
  path: string,
): AppDataEntry | undefined {
  if (dictionary === undefined) return undefined
  const target = path.replace(/^\.\//, "").replace(/\/+$/, "")
  for (const entry of dictionary.entries) {
    if (entry.path === target) return entry
  }
  const top = dataTopLevelName(target)
  for (const entry of dictionary.entries) {
    if (entry.path === top) return entry
  }
  return undefined
}
