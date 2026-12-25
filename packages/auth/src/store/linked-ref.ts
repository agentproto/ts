/**
 * Linked credential refs: a `credentialRef` that names WHERE another tool keeps
 * a key instead of a slot of our own. Nothing is copied: `KeychainStore.read`
 * reads the owning file at use time, so a rotated key is picked up, a removed
 * key reads as absent, and there is no second copy to clean up.
 *
 * The only linked source is the operator's Hermes config (`hermesHomeDir`), and
 * only for the keys listed here: a ref can never name an arbitrary file or an
 * arbitrary key. The `:` keeps these refs apart from store slots, whose names
 * (`SLUG_RE` in `profile-provision.ts`) cannot contain one.
 */

import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join, posix, win32 } from "node:path"

/** The operator's own Hermes home, by Hermes' own rule (`hermes_constants.py`):
 *  `$HERMES_HOME`, trimmed, with variables then a leading `~` expanded; else
 *  `~/.hermes`, or `hermes` in the local app data on Windows. Not a session's
 *  private one. An unknown variable stays as written, as it does in Hermes. */
export function hermesHomeDir(
  opts: { homeDir?: string; env?: Record<string, string | undefined>; platform?: NodeJS.Platform } = {},
): string {
  const { homeDir = homedir(), env = process.env, platform = process.platform } = opts
  const windows = platform === "win32"
  const path = windows ? win32 : posix
  const explicit = env.HERMES_HOME?.trim()
  if (explicit) {
    const variables = windows ? /\$\{(\w+)\}|\$(\w+)|%(\w+)%/g : /\$\{(\w+)\}|\$(\w+)/g
    const expanded = explicit.replace(variables, (text, a, b, c) => env[a ?? b ?? c] ?? text)
    return (windows ? /^~(?=$|[\\/])/ : /^~(?=$|\/)/).test(expanded) ? path.join(homeDir, expanded.slice(1)) : expanded
  }
  if (!windows) return path.join(homeDir, ".hermes")
  return path.join(env.LOCALAPPDATA?.trim() || path.join(homeDir, "AppData", "Local"), "hermes")
}

const HERMES_REF_PREFIX = "hermes-config:"

/** The Hermes config keys that can be linked, with the endpoint each serves. */
export const HERMES_CONFIG_KEYS: ReadonlyArray<{ key: string; endpoint: string }> = [
  { key: "OPENROUTER_API_KEY", endpoint: "openrouter" },
  { key: "OPENAI_API_KEY", endpoint: "openai" },
]

/** The `credentialRef` that links to `key` in the Hermes config. */
export function hermesConfigRef(key: string): string {
  return `${HERMES_REF_PREFIX}${key}`
}

/** True when `ref` links to a key another tool owns (read-only for us). */
export function isLinkedCredentialRef(ref: string): boolean {
  return ref.startsWith(HERMES_REF_PREFIX)
}

/** True when `ref` links to a known key AND that key serves `endpoint`: a
 *  profile must never bill one vendor with another vendor's key. */
export function linkedRefServes(ref: string, endpoint: string): boolean {
  return HERMES_CONFIG_KEYS.some(k => hermesConfigRef(k.key) === ref && k.endpoint === endpoint)
}

/**
 * Extract a `KEY: <value>` value from YAML text: a minimal, dependency-free
 * reader (the first `key:` line, without its quotes or a trailing comment).
 * Not supported, since an API key needs neither: escapes inside quotes (`"a\"b"`,
 * `'it''s'`) and block values (`key: |`) come back as they are written on the
 * line. `undefined` when the key is absent or blank. The value is a SECRET: callers must never echo it.
 */
export function readYamlKeyValue(raw: string, key: string): string | undefined {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const re = new RegExp(`^[ \\t]*${escaped}[ \\t]*:[ \\t]*(.*)$`, "m")
  const m = re.exec(raw)
  if (!m) return undefined
  const text = (m[1] ?? "").trim()
  // A quoted value ends at its closing quote; a plain one at ` #`.
  const quoted = /^(?:"([^"]*)"|'([^']*)')\s*(?:#.*)?$/.exec(text)
  const value = quoted ? (quoted[1] ?? quoted[2] ?? "") : text.replace(/(?:^|\s+)#.*$/, "")
  return value.length > 0 ? value : undefined
}

/**
 * Read the key a linked ref points at. `undefined` when the ref names no known
 * key, the file is missing, or the key is absent or blank; any other read
 * failure (permissions) throws.
 */
export async function readLinkedCredential(
  ref: string,
  hermesHome: string = hermesHomeDir(),
): Promise<string | undefined> {
  const key = ref.slice(HERMES_REF_PREFIX.length)
  if (!isLinkedCredentialRef(ref) || !HERMES_CONFIG_KEYS.some(k => k.key === key)) return undefined
  let raw: string
  try {
    raw = await readFile(join(hermesHome, "config.yaml"), "utf8")
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined
    throw err
  }
  return readYamlKeyValue(raw, key)
}
