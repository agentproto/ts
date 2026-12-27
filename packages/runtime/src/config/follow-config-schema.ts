/**
 * The daemon config's `follow` block: session-follow keys.
 * Kept in its own module so the frozen config schema stays at its line cap.
 */

import { z } from "zod"
import type { ConfigKeyEntry } from "./config-schema.js"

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
