/**
 * The committed data-policy registry.
 *
 * A versioned collection of generic facts about an INFERENCE ACCESS — one
 * entry per (route, access kind, tier, model variant, region) launch facts a
 * caller actually selects. It is deliberately the catalog's data only: an
 * operator's own gateway or a self-hosted deployment adds its own entries
 * through {@link DataPolicyRegistrySchema} rather than editing this one.
 *
 * Facts, never sentences: the reader-facing phrasing belongs to the surface
 * that renders them, so the same entry can be shown in any language.
 *
 * `version` moves whenever a published fact changes. A reader keeps the
 * version it resolved with, so an old trace still says what was claimed then.
 */

import { DataPolicyRegistrySchema, type DataPolicyEntry, type DataPolicyRegistry } from "./schema.js"
import { DATA_POLICY_SOURCES } from "./sources.js"
import { ACCOUNT_ENTRIES } from "./entries/accounts.js"
import { API_KEY_ENTRIES } from "./entries/api-keys.js"
import { ROUTER_ENTRIES } from "./entries/routers.js"
import { OPENCODE_ENTRIES } from "./entries/opencode.js"
import { LOCAL_ENTRIES } from "./entries/local.js"

/** Bumped on any change to a published fact. */
export const DATA_POLICY_VERSION = "2027-01-01.1"

/** The day this version was published. */
export const DATA_POLICY_PUBLISHED_AT = "2027-01-01"

/** Every entry, in the order the registry publishes them. */
export const DATA_POLICY_ENTRIES: readonly DataPolicyEntry[] = [
  ...ACCOUNT_ENTRIES,
  ...API_KEY_ENTRIES,
  ...ROUTER_ENTRIES,
  ...OPENCODE_ENTRIES,
  ...LOCAL_ENTRIES,
]

/**
 * The registry, parsed once at import. Parsing here means a malformed entry is
 * a load-time failure with a path, not a `undefined` three layers down in a
 * launch preview. Cross-entry rules (unique matches, cited facts) are checked
 * by `validateDataPolicyRegistry` — in the package's tests, so the package
 * never depends on that check having run to be usable.
 */
export const DATA_POLICY_REGISTRY: DataPolicyRegistry = DataPolicyRegistrySchema.parse({
  version: DATA_POLICY_VERSION,
  publishedAt: DATA_POLICY_PUBLISHED_AT,
  sources: DATA_POLICY_SOURCES,
  entries: DATA_POLICY_ENTRIES,
})
