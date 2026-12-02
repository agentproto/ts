/**
 * Static loaders for the first-party providers this package depends on and
 * the runtime does not (see `packages/runtime/src/first-party-modules.ts` for
 * why a provider needs a literal import to survive bundling). Imported for
 * its side effect by the `agentproto` entry, before any registry probes.
 */

import { registerFirstPartyModules } from "@agentproto/runtime"

type ProviderModule = Record<string, unknown>

registerFirstPartyModules({
  "@agentproto/sandbox-box": () =>
    import("@agentproto/sandbox-box") as unknown as Promise<ProviderModule>,
  "@agentproto/sandbox-instabox": () =>
    import("@agentproto/sandbox-instabox") as unknown as Promise<ProviderModule>,
})
