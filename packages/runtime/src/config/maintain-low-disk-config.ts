/** The `maintain.lowDiskFreeGb` setting (maintain workflow low-disk alert). */

import { z } from "zod"

import type { ConfigKeyEntry } from "./config-schema.js"

export const MAINTAIN_LOW_DISK_CONFIG_KEYS: readonly ConfigKeyEntry[] = [
  {
    path: "maintain.lowDiskFreeGb",
    schema: z.number().nonnegative(),
    apply: "hot",
    writable: true,
    section: "defaults",
    label: "Maintain: low disk alert threshold (GiB)",
    help: "A maintain run warns in its report and notifies through its `notify` target when free space on the volume holding the repo or its worktrees falls below this many GiB. Default 20.",
  },
]
