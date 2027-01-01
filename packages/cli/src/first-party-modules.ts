/**
 * Static loaders for the first-party providers this package depends on (see
 * `packages/runtime/src/first-party-modules.ts` for why a provider needs a
 * literal import to survive bundling). All five sandboxes are hard
 * `dependencies` of the CLI, so they are always present: plain loaders, which
 * replace the runtime's guarded ones for sandbox-computer and sandbox-e2b.
 * Imported for its side effect by the `agentproto` entry, before any registry
 * probes.
 */

import { registerFirstPartyModules } from "@agentproto/runtime"

type ProviderModule = Record<string, unknown>

registerFirstPartyModules({
  "@agentproto/sandbox-computer": () =>
    import("@agentproto/sandbox-computer") as unknown as Promise<ProviderModule>,
  "@agentproto/sandbox-e2b": () =>
    import("@agentproto/sandbox-e2b") as unknown as Promise<ProviderModule>,
  "@agentproto/sandbox-box": () =>
    import("@agentproto/sandbox-box") as unknown as Promise<ProviderModule>,
  "@agentproto/sandbox-daytona": async (): Promise<ProviderModule> =>
    import("@agentproto/sandbox-daytona"),
  "@agentproto/sandbox-instabox": () =>
    import("@agentproto/sandbox-instabox") as unknown as Promise<ProviderModule>,
  "@agentproto/sandbox-gaara": async (): Promise<ProviderModule> =>
    import("@agentproto/sandbox-gaara"),
})
