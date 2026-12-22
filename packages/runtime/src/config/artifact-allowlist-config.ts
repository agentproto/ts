/**
 * Zod schema and declared config key for `sessions.artifactAllowedDirs`
 * (session artifact `sourcePath` allow-list). Empty or unset refuses every
 * `sourcePath` import; inline `bytes` still work.
 */

import { z } from "zod"

import type { ConfigKeyEntry } from "./config-schema.js"

export const sessionArtifactAllowedDirsSchema = z.array(z.string().min(1))

export const SESSION_ARTIFACT_CONFIG_KEYS: readonly ConfigKeyEntry[] = [
  {
    path: "sessions.artifactAllowedDirs",
    schema: sessionArtifactAllowedDirsSchema,
    apply: "restart",
    writable: false,
    section: "daemon",
    label: "Session artifact allowed directories",
    help: "Directories a session artifact `sourcePath` may be copied from. Empty or unset refuses every `sourcePath`; inline `bytes` still work. Symlinks resolve before the check. Read at boot; hand-edit only.",
    default: [],
  },
]
