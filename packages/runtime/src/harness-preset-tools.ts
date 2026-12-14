/**
 * MCP tools for the harness→profile binding lifecycle (list / create / delete /
 * set-default) over `~/.agentproto/harness-presets.json`.
 *
 * A {@link HarnessPreset} pins, per adapter harness, WHICH auth profile +
 * default model a fresh spawn bills through when the caller names neither — the
 * persisted replacement for re-picking the profile every spawn. The daemon owns
 * the file, so a remote client (the VS Code extension, a cloud operator)
 * mutates presets through these verbs rather than writing the file itself.
 *
 * These carry no secret in either direction: a preset holds only a `profileRef`
 * (an auth-profile id) and a `defaultModel` string. Validation (profile exists +
 * enabled, model in the profile's allowlist, one default per harness) lives in
 * the store, so every surface — MCP here, CLI, editor — enforces it identically.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { z } from "zod"
import { turnRetryInputSchema } from "./lifecycle/turn-retry-policy.js"
import { getAuthProfile } from "@agentproto/auth"
import { AccountSlotError, isSlotRef, resolveProfileRef } from "./accounts/slots.js"
import { registerBuiltinTool } from "@agentproto/mcp-server"
import { catchErrors, paginated } from "@agentproto/tool"
import {
  addHarnessPreset,
  listHarnessPresets,
  removeHarnessPreset,
  setDefaultPreset,
  HarnessPresetValidationError,
  type HarnessPresetValidationDeps,
  type HarnessPreset,
} from "./harness-preset-store.js"

function text(value: string | object): {
  content: Array<{ type: "text"; text: string }>
} {
  return {
    content: [
      {
        type: "text",
        text: typeof value === "string" ? value : JSON.stringify(value),
      },
    ],
  }
}

function errorText(message: string): {
  content: Array<{ type: "text"; text: string }>
  isError: true
} {
  return { content: [{ type: "text", text: message }], isError: true }
}

/** One `harness_preset_list` row before projection — the store's preset plus
 *  the list-time profile-status enrichment. */
export type HarnessPresetListRow = HarnessPreset & {
  /** True when `profileRef` is a disabled or missing profile — a preset a
   *  spawn cannot actually bill through. */
  profileDisabled: boolean
  /** True only when `profileRef` references no profile at all. */
  profileMissing?: true
}

/**
 * `harness_preset_list`'s COMPACT per-row projection. The store row is
 * already the minimal useful shape — every field is consumed (runner-select
 * reads `harnessSlug`/`isDefault`/`name`/`profileDisabled`/`defaultModel`;
 * spawn-side consumers read `profileRef`; management verbs key on `id`) — so
 * the projection is an explicit ALLOWLIST of exactly those fields: it pins
 * the wire shape and drops any future store field by default, with
 * `full: true` / `compact: false` as the escape hatch for the untrimmed row.
 */
export const compactHarnessPresetRow = (p: HarnessPresetListRow) => ({
  id: p.id,
  harnessSlug: p.harnessSlug,
  name: p.name,
  ...(p.profileRef !== undefined ? { profileRef: p.profileRef } : {}),
  ...(p.defaultModel !== undefined ? { defaultModel: p.defaultModel } : {}),
  isDefault: p.isDefault,
  profileDisabled: p.profileDisabled,
  ...(p.profileMissing ? { profileMissing: p.profileMissing } : {}),
})

export interface HarnessPresetToolsDeps {
  /** Profile lookup backing each listed preset's `profileDisabled`/
   *  `profileMissing` status. Defaults to the real `@agentproto/auth`
   *  lookup — same seam `HarnessPresetValidationDeps.getProfile` is
   *  injected through on the store side, so tests can stub it here too. */
  getProfile?: HarnessPresetValidationDeps["getProfile"]
}

export function registerHarnessPresetTools(server: McpServer, deps: HarnessPresetToolsDeps = {}): void {
  const getProfile = deps.getProfile ?? getAuthProfile

  // ── harness_preset_list ───────────────────────────────────────
  // Migrated onto the AIP contract layer (defineTool + implementTool +
  // toMcpTool): pagination/compact/fields via `paginated()` and error
  // normalization via `catchErrors()` at registration.
  const harnessPresetListSchema = z.object({
    harnessSlug: z
      .string()
      .optional()
      .describe("Keep only presets for this adapter harness (e.g. hermes)."),
  })
  type HarnessPresetListInput = z.infer<typeof harnessPresetListSchema>

  registerBuiltinTool<HarnessPresetListInput, HarnessPresetListRow[]>(server, {
    id: "harness_preset_list",
    description: "List the harness→profile presets configured on this host (from " +
      "`~/.agentproto/harness-presets.json`). Each preset pins, for one adapter " +
      "harness, which auth profile (`profileRef`) and default model " +
      "(`defaultModel`) a fresh spawn bills through when the caller names " +
      "neither, plus whether it is that harness's default (`isDefault`). Each " +
      "entry also carries `profileDisabled` (true when `profileRef` is a " +
      "disabled or missing profile — a preset a spawn cannot actually bill " +
      "through) and `profileMissing` (true only when `profileRef` references " +
      "no profile at all). No secret is returned — only profile ids. " +
      "Optionally filter to one harness slug. COMPACT BY DEFAULT: rows are the " +
      "documented preset shape; `full: true` (or `compact: false`) returns " +
      "the untrimmed enriched row.",
    inputSchema: harnessPresetListSchema,
    handler: async (input) => {
      const presets = await listHarnessPresets(input.harnessSlug)
      return Promise.all(
        presets.map(async preset => {
          // No profileRef: the harness bills on its own login, nothing to check.
          if (preset.profileRef === undefined) return { ...preset, profileDisabled: false }
          // A slot-backed preset reports the status of the profile its slot
          // points at now; an unresolvable slot cannot bill either.
          let profileRef = preset.profileRef
          if (isSlotRef(profileRef)) {
            try {
              profileRef = (await resolveProfileRef(profileRef, { getAuthProfile: getProfile })).profileRef
            } catch (err) {
              const disabledOnly = err instanceof AccountSlotError && err.code === "account_slot_profile_disabled"
              return disabledOnly
                ? { ...preset, profileDisabled: true }
                : { ...preset, profileDisabled: true, profileMissing: true as const }
            }
          }
          const profile = await getProfile(profileRef)
          if (!profile) return { ...preset, profileDisabled: true, profileMissing: true as const }
          return { ...preset, profileDisabled: profile.disabled === true }
        }),
      )
    },
    transformers: [
      catchErrors(),
      paginated({
        project: compactHarnessPresetRow,
        keyOf: p => p.id,
        maxLimit: 200,
        itemKey: "presets",
      }),
    ],
  })

  // ── harness_preset_create ─────────────────────────────────────
  server.tool(
    "harness_preset_create",
    "Create (or replace, by id) a harness→profile preset. Binds an adapter " +
      "harness to an auth profile + default model that a fresh spawn uses when " +
      "the caller pins neither. `profileRef` and `defaultModel` are optional: no " +
      "`profileRef` = the harness bills on its own login (no `access` is sent), " +
      "no `defaultModel` = the vendor default. Rejects a `profileRef` that references no " +
      "existing/enabled auth profile, or a `defaultModel` the profile's " +
      "allowlist can't service. Passing `isDefault: true` demotes every other " +
      "preset for the same harness (at most one default per harness).",
    {
      id: z.string().describe("Stable, unique preset id (e.g. hm-cheap)."),
      harnessSlug: z.string().describe("Adapter harness slug this preset binds (e.g. hermes)."),
      name: z.string().describe("Human-readable display name (e.g. Cheap)."),
      profileRef: z.string().optional().describe("Optional. Omit when the harness bills on its OWN login (e.g. claude-code-cloud, or claude-code/codex logged in): a spawn through this default then passes no `access`. Otherwise the auth-profile id to bill through (must exist and be enabled), or an account slot `slot:<name>` (config.json accountSlots), resolved again at each spawn."),
      defaultModel: z.string().optional().describe("Optional model id applied at spawn (e.g. z-ai/glm-5.2). Omit for the harness/vendor default (no model sent)."),
      isDefault: z
        .boolean()
        .optional()
        .describe("Make this the harness's default preset (demotes any prior default). Default false."),
      turnRetry: turnRetryInputSchema
        .optional()
        .describe("Optional turnRetry (incl. `rotate`) applied to spawns using this default preset; see tool_help agent_start."),
    },
    async ({ id, harnessSlug, name, profileRef, defaultModel, isDefault, turnRetry }) => {
      try {
        const preset = await addHarnessPreset({
          id,
          harnessSlug,
          name,
          ...(profileRef ? { profileRef } : {}),
          ...(defaultModel ? { defaultModel } : {}),
          isDefault: isDefault ?? false,
          ...(turnRetry ? { turnRetry } : {}),
        })
        return text({ preset })
      } catch (err) {
        if (err instanceof HarnessPresetValidationError) {
          return errorText(`harness_preset_create rejected: ${err.message}`)
        }
        return errorText(
          `harness_preset_create failed: ${err instanceof Error ? err.message : String(err)}`,
        )
      }
    },
  )

  // ── harness_preset_delete ─────────────────────────────────────
  server.tool(
    "harness_preset_delete",
    "Delete a harness→profile preset by id. Idempotent: a missing id returns " +
      "`{ deleted: false }`.",
    {
      id: z.string().describe("The preset id to delete."),
    },
    async ({ id }) => {
      try {
        const deleted = await removeHarnessPreset(id)
        return text({ deleted })
      } catch (err) {
        return errorText(
          `harness_preset_delete failed: ${err instanceof Error ? err.message : String(err)}`,
        )
      }
    },
  )

  // ── harness_preset_set_default ────────────────────────────────
  server.tool(
    "harness_preset_set_default",
    "Mark a preset as THE default for its harness, demoting every other preset " +
      "that shares the harness slug (at most one default per harness). Rejects " +
      "an unknown preset id, or a `harnessSlug` that disagrees with the " +
      "preset's own.",
    {
      harnessSlug: z.string().describe("The adapter harness slug the default is for."),
      presetId: z.string().describe("The preset id to mark default."),
    },
    async ({ harnessSlug, presetId }) => {
      try {
        const preset = await setDefaultPreset(harnessSlug, presetId)
        return text({ preset })
      } catch (err) {
        if (err instanceof HarnessPresetValidationError) {
          return errorText(`harness_preset_set_default rejected: ${err.message}`)
        }
        return errorText(
          `harness_preset_set_default failed: ${err instanceof Error ? err.message : String(err)}`,
        )
      }
    },
  )
}
