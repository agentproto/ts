/**
 * Zod schema and documented config key of `defaults.spawn.bundleValidation`,
 * kept in its own module so the frozen `config-schema.ts` stays at its line cap
 * (`config-schema.ts` re-exports and spreads them).
 */

import { z } from "zod"
import type { BundleValidationMode } from "../bundles.js"
import type { ConfigKeyEntry } from "./config-schema.js"

export const bundleValidationConfigSchema: z.ZodType<BundleValidationMode> = z.union([
  z.literal("warn"),
  z.literal("strict"),
])

export const BUNDLE_VALIDATION_CONFIG_KEYS: readonly ConfigKeyEntry[] = [
  {
    path: "defaults.spawn.bundleValidation",
    schema: bundleValidationConfigSchema,
    apply: "hot",
    writable: true,
    section: "defaults",
    label: "Bundle name validation mode",
    help: 'How agent_start handles an unknown id in `bundles`: warn (default) skips it with a warning naming close valid bundles; strict refuses the spawn with error unknown_bundle and lists the valid bundle names.',
    default: "warn",
  },
]
