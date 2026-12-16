/**
 * Description, input shape and handler of the `harness_capabilities` MCP
 * tool, kept out of `agent-tools.ts` (runtime-freeze line cap).
 *
 * `harness` is the canonical argument; `adapter` is its deprecated alias and
 * every use of it adds the dated warning (`harness-alias.ts`). The lister
 * still takes the slug under its own `adapter` key — that rename is a
 * separate step.
 */
import { z } from "zod"
import type { AdapterCapabilitiesLister } from "../http/http-adapter-types.js"
import { adapterDeprecation, conflictingHarnessAlias } from "../harness-alias.js"

export const HARNESS_CAPABILITIES_DESCRIPTION =
  "Introspect what an installed harness can actually DO on this " +
  "host — where its credentials live, which billing providers it can " +
  "reach (and whether a credential is present for each, never the " +
  "credential value), how it discovers/reports its model list, whether " +
  "it can front an OpenAI/Anthropic-compatible endpoint, and how a " +
  "model/posture choice gets applied at spawn time. Complements " +
  "`harness_list` (static manifest fields) with the live/parsed picture " +
  "from each harness's own native config/creds store, falling back to a " +
  "manifest-only projection when no live discovery is available."

export const harnessCapabilitiesShape = {
  harness: z
    .string()
    .optional()
    .describe("Keep only this harness slug. Omit for every installed harness."),
  adapter: z
    .string()
    .optional()
    .describe("Deprecated alias of `harness`; removed in the next major of @agentproto/runtime."),
}

export async function handleHarnessCapabilities(
  input: { harness?: string; adapter?: string },
  listHarnessCapabilities: AdapterCapabilitiesLister | undefined,
) {
  if (conflictingHarnessAlias(input)) {
    return {
      content: [
        {
          type: "text" as const,
          text:
            `harness_capabilities: received both harness="${input.harness}" and ` +
            `adapter="${input.adapter}" — when both are given they must name the same ` +
            "harness (omit one).",
        },
      ],
      isError: true,
    }
  }
  const harness = input.harness ?? input.adapter
  if (!listHarnessCapabilities) {
    return {
      content: [
        {
          type: "text" as const,
          text:
            "harness_capabilities is not enabled — the daemon was started without " +
            "a capabilities lister. Wire `@agentproto/cli`'s harness-capabilities " +
            "lister via `createGateway({ listHarnessCapabilities })`.",
        },
      ],
      isError: true,
    }
  }
  try {
    const capabilities = await listHarnessCapabilities(harness ? { adapter: harness } : undefined)
    return {
      content: [
        { type: "text" as const, text: JSON.stringify({ capabilities }) },
        ...(input.adapter !== undefined
          ? [
              {
                type: "text" as const,
                text: `warning: harness_capabilities: ${adapterDeprecation("adapter", "harness")}`,
              },
            ]
          : []),
      ],
    }
  } catch (err) {
    return {
      content: [
        {
          type: "text" as const,
          text: `harness_capabilities failed: ${err instanceof Error ? err.message : String(err)}`,
        },
      ],
      isError: true,
    }
  }
}
