/**
 * The `defaults.sandbox.checkpoint.push` setting: whether a sandbox checkpoint
 * snapshot may be pushed to the origin remote. Its own key list, so the large
 * `config-schema.ts` does not grow.
 */

import { z } from "zod"

import type { ConfigKeyEntry } from "./config-schema.js"

export const CHECKPOINT_PUSH_CONFIG_KEYS: readonly ConfigKeyEntry[] = [
  {
    path: "defaults.sandbox.checkpoint.push",
    schema: z.enum(["private-only", "always", "never"]),
    apply: "hot",
    writable: true,
    section: "defaults",
    label: "Sandbox checkpoint push policy",
    help: 'Whether the checkpoint snapshot is pushed to the origin remote: "private-only" (default: only when the host API says the repository is not public; unknown visibility pushes nothing and keeps a bundle on the host), "always" (explicit opt-in, no check) or "never". Applies to the next sandbox spawn.',
    default: "private-only",
  },
]
