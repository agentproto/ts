/**
 * The daemon config's `follow` block: session-follow keys.
 * Kept in its own module so the frozen config schema stays at its line cap.
 */

import { readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { z } from "zod"
import { agentprotoHome } from "../agentproto-home.js"
import type { FollowSilentTurnsInput } from "../orchestration/follow-silent-turns.js"
import type { ConfigKeyEntry } from "./config-schema.js"

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
const strings = (value: unknown): string[] | undefined =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : undefined

let cachedSilentTurns: {
  path: string
  ino: number
  mtimeMs: number
  size: number
  value: FollowSilentTurnsInput | undefined
} | undefined

/** Synchronously read `follow.silentTurns` from `config.json`, cached by file
 *  identity (inode/mtime/size). Used at turn-end event intake so a
 *  `config_set` / `PATCH /config` write (which rewrites the file before it
 *  returns) is visible on the very next event, and a removed marker cannot
 *  keep dropping events while no digest flushes to reload the config. */
export function followSilentTurnsFromConfigFile(): FollowSilentTurnsInput | undefined {
  const path = join(agentprotoHome(), "config.json")
  try {
    const st = statSync(path)
    if (
      cachedSilentTurns &&
      cachedSilentTurns.path === path &&
      cachedSilentTurns.ino === st.ino &&
      cachedSilentTurns.mtimeMs === st.mtimeMs &&
      cachedSilentTurns.size === st.size
    ) {
      return cachedSilentTurns.value
    }
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown
    const follow = isRecord(parsed) && isRecord(parsed.follow) ? parsed.follow : undefined
    const raw = follow && isRecord(follow.silentTurns) ? follow.silentTurns : undefined
    const texts = strings(raw?.texts)
    const tools = strings(raw?.tools)
    const value: FollowSilentTurnsInput | undefined =
      texts !== undefined || tools !== undefined
        ? { ...(texts !== undefined ? { texts } : {}), ...(tools !== undefined ? { tools } : {}) }
        : undefined
    cachedSilentTurns = { path, ino: st.ino, mtimeMs: st.mtimeMs, size: st.size, value }
    return value
  } catch {
    cachedSilentTurns = undefined
    return undefined
  }
}

export const FOLLOW_CONFIG_KEYS: readonly ConfigKeyEntry[] = [
  {
    path: "follow.silentTurns.texts",
    schema: z.array(z.string()),
    apply: "hot",
    writable: true,
    section: "advanced",
    label: "Session-follow silent turn phrases",
    help:
      "Final assistant messages that mean a completed turn has nothing to report (whole message, trimmed, case-insensitive). " +
      "A turn ending with one is dropped like an empty turn while the follow's skipEmptyTurns is true. Never hides a question, " +
      "an error, an awaiting-input turn or a PR event. Empty by default.",
    default: [],
  },
  {
    path: "follow.silentTurns.tools",
    schema: z.array(z.string()),
    apply: "hot",
    writable: true,
    section: "advanced",
    label: "Session-follow silent turn tools",
    help:
      "Tool names whose call marks a completed turn as a silent no-op; dropped like an empty turn while skipEmptyTurns is true. " +
      "Never hides a question, an error, an awaiting-input turn or a PR event. Empty by default.",
    default: [],
  },
]
