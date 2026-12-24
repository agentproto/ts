/**
 * Patch of `settings.json`, field by field. Only the fields below can be
 * written; any other key is refused and no other file is touched.
 * Dependency-free Node.
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { randomBytes } from "node:crypto"
import { join } from "node:path"

export const CAPS_DEFAULT_MIN = 1
export const CAPS_DEFAULT_MAX = 1000
export const STALE_MIN = 5
export const STALE_MAX = 1440
const KEYS = ["connection", "mailbox", "connections_url", "caps", "stale_after_min"]

const isRecord = v => typeof v === "object" && v !== null && !Array.isArray(v)

function boundedInt(value, min, max, label) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${label} must be an integer from ${min} to ${max}`)
  }
  return value
}

/** Returns the validated fields of a patch as `{ field: value }`, or throws. */
export function validatePatch(patch) {
  if (!isRecord(patch)) throw new Error("patch must be a JSON object")
  const out = {}
  for (const key of Object.keys(patch)) {
    if (!KEYS.includes(key)) throw new Error(`unknown setting "${key}" (allowed: ${KEYS.join(", ")})`)
  }
  for (const key of ["connection", "mailbox"]) {
    if (!(key in patch)) continue
    const v = patch[key]
    if (v !== null && (typeof v !== "string" || v.trim() === "" || v.length > 200)) {
      throw new Error(`${key} must be a non-empty string or null`)
    }
    out[key] = v === null ? null : v.trim()
  }
  if ("connections_url" in patch) {
    const v = patch.connections_url
    if (typeof v !== "string" || v.length > 2000) throw new Error("connections_url must be a string")
    const url = v.trim()
    const httpUrl = /^https?:\/\/[^\s]+$/i.test(url)
    const hostPath = /^\/(?![/\\])[^\s]*$/.test(url)
    if (url !== "" && !httpUrl && !hostPath) throw new Error("connections_url must be empty, an http(s) address or a path on the host such as /connections")
    out.connections_url = url
  }
  if ("caps" in patch) {
    const caps = patch.caps
    if (!isRecord(caps)) throw new Error("caps must be an object")
    for (const k of Object.keys(caps)) if (k !== "default") throw new Error(`unknown caps field "${k}" (allowed: default)`)
    out.caps = { default: boundedInt(caps.default, CAPS_DEFAULT_MIN, CAPS_DEFAULT_MAX, "caps.default") }
  }
  if ("stale_after_min" in patch) out.stale_after_min = boundedInt(patch.stale_after_min, STALE_MIN, STALE_MAX, "stale_after_min")
  if (Object.keys(out).length === 0) throw new Error("patch is empty")
  return out
}

async function readSettings(dir) {
  let raw
  try {
    raw = await readFile(join(dir, "settings.json"), "utf8")
  } catch (err) {
    if (err && err.code === "ENOENT") return {}
    throw err
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error("settings.json is not valid JSON; fix or remove it first")
  }
  if (!isRecord(parsed)) throw new Error("settings.json is not a JSON object; fix or remove it first")
  return parsed
}

/** Applies a patch and returns the settings as written. */
export async function setSettings(dir, patch) {
  const fields = validatePatch(patch)
  const current = await readSettings(dir)
  const next = { ...current }
  for (const [key, value] of Object.entries(fields)) {
    next[key] = key === "caps" ? { ...(isRecord(current.caps) ? current.caps : {}), ...value } : value
  }
  await mkdir(dir, { recursive: true })
  const tmp = join(dir, `.settings.${randomBytes(4).toString("hex")}.tmp`)
  await writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`)
  await rename(tmp, join(dir, "settings.json"))
  return next
}
