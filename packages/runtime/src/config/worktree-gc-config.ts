/** The `worktrees.gcOnPrEnd` setting (`git/pr-end-gc.ts`). */

import { z } from "zod"

import type { ConfigKeyEntry } from "./config-schema.js"

export const WORKTREE_GC_CONFIG_KEYS: readonly ConfigKeyEntry[] = [
  {
    path: "worktrees.gcOnPrEnd",
    schema: z.boolean(),
    apply: "hot",
    writable: true,
    section: "defaults",
    label: "Remove worktree when its PR ends",
    help: "When a watched pull request is merged or closed, remove the local worktree on its branch if nothing can be lost: clean, merged or provably in base, idle for 2 h, no live session, no open file. Anything uncertain is kept.",
    default: false,
  },
]
