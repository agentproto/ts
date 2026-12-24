/**
 * `agentproto preset` — CRUD for user-owned session presets.
 *
 * Singular on purpose: `agentproto presets` remains the read-only catalogue
 * of static provider gateway presets; this command manages combinations a
 * user has saved for their own spawns.
 */

import { parseArgs } from "node:util"
import {
  deleteUserPreset,
  getUserPreset,
  listUserPresets,
  saveUserPreset,
  type UserPreset,
} from "@agentproto/runtime/user-presets"
import {
  getDefaultHarnessPreset,
  resolveSessionConfig,
  type HarnessPresetOverlay,
} from "@agentproto/runtime"
import { harnessFlag } from "../util/harness-flag.js"

const USAGE = `agentproto preset — manage saved spawn configurations

Usage:
  agentproto preset list [--json]
  agentproto preset show <id> [--json]
  agentproto preset resolve <id> [--harness <slug>] [--json]
  agentproto preset add <id> --label <label> [axis flags]
  agentproto preset delete <id>

Axis flags for add:
  --harness <slug>          harness (e.g. hermes); --adapter is a deprecated alias
  --model <ref>             model identity/ref
  --gateway <id>            billing gateway/route
  --base-url <url>          custom gateway URL (requires --gateway)
  --profile <profileRef>    named auth profile
  --posture <value>         default|plan|accept-edits|bypass|read-only
  --mode-id <id>            raw harness posture mode (mutually exclusive with --posture)
  --effort <value>          low|medium|high|xhigh|max|ultracode
  --context <profile>       full|lean or an adapter-specific profile
  --tag <tag>               discovery tag (repeatable)
  --extends <id>            apply another preset first (repeatable, left to right)
  --default-for <slug>      make this the default preset for a harness
  --allow-list <id>         model list this preset allows (repeatable)
  --block-list <id>         model list this preset blocks (repeatable)

resolve prints every resolved axis with the layer that produced it
(manifest, host, definition, harness-preset, preset:<id>,
preset-default:<id>, request). The same resolution runs at spawn time.

Examples:
  agentproto preset add example-preset --label "Example preset" \\
    --harness <harness> --model <vendor/model> --gateway <gateway> \\
    --profile <profile-ref> --posture bypass --effort high \\
    --tag <tag> --allow-list <allow-list-id>
  agentproto preset resolve example-preset --harness <harness>
  agentproto preset list
`

export async function runPreset(args: readonly string[]): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(USAGE)
    return 0
  }
  const sub = args[0]
  if (sub === "list") return list(args.slice(1))
  if (sub === "show") return show(args.slice(1))
  if (sub === "resolve") return resolvePreset(args.slice(1))
  if (sub === "add") return add(args.slice(1))
  if (sub === "delete") return remove(args.slice(1))
  process.stderr.write(sub ? `agentproto preset: unknown subcommand "${sub}"\n` : USAGE)
  return 2
}

async function list(args: readonly string[]): Promise<number> {
  const { values } = parseArgs({
    args: [...args],
    strict: true,
    allowPositionals: false,
    options: { json: { type: "boolean" } },
  })
  const presets = await listUserPresets()
  if (values.json) {
    process.stdout.write(JSON.stringify(presets, null, 2) + "\n")
    return 0
  }
  if (presets.length === 0) {
    process.stdout.write("No user presets. Add one with `agentproto preset add <id> --label <label>`.\n")
    return 0
  }
  process.stdout.write(`${"ID".padEnd(22)}  ${"LABEL".padEnd(28)}  HARNESS        MODEL\n`)
  for (const preset of presets) {
    process.stdout.write(
      `${preset.id.padEnd(22)}  ${preset.label.padEnd(28)}  ` +
        `${(preset.harness ?? preset.adapter ?? "—").padEnd(13)}  ${preset.model ?? "—"}\n`,
    )
  }
  return 0
}

async function show(args: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args],
    strict: true,
    allowPositionals: true,
    options: { json: { type: "boolean" } },
  })
  const id = positionals[0]
  if (!id || positionals.length > 1) return missingId("show")
  const preset = await getUserPreset(id)
  if (!preset) {
    process.stderr.write(`agentproto preset show: no preset "${id}".\n`)
    return 1
  }
  if (values.json) process.stdout.write(JSON.stringify(preset, null, 2) + "\n")
  else {
    process.stdout.write(`${preset.label} (${preset.id})\n`)
    for (const [key, value] of Object.entries(preset)) {
      if (key !== "id" && key !== "label" && value !== undefined) {
        process.stdout.write(`  ${key}: ${typeof value === "string" ? value : JSON.stringify(value)}\n`)
      }
    }
  }
  return 0
}

async function resolvePreset(args: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args],
    strict: true,
    allowPositionals: true,
    options: {
      harness: { type: "string" },
      json: { type: "boolean" },
    },
  })
  const id = positionals[0]
  if (!id || positionals.length > 1) return missingId("resolve")
  const presets = await listUserPresets()
  const preset = presets.find(entry => entry.id === id)
  if (!preset) {
    process.stderr.write(`agentproto preset resolve: no preset "${id}".\n`)
    return 1
  }
  const harness = values.harness ?? preset.harness ?? preset.adapter
  const harnessPreset = harness ? await getDefaultHarnessPreset(harness) : undefined
  const overlay: HarnessPresetOverlay | undefined = harnessPreset
    ? {
        id: harnessPreset.id,
        ...(harnessPreset.profileRef !== undefined ? { access: { profileRef: harnessPreset.profileRef } } : {}),
        ...(harnessPreset.defaultModel !== undefined ? { model: harnessPreset.defaultModel } : {}),
        turnRetry: harnessPreset.turnRetry,
      }
    : undefined
  const resolution = resolveSessionConfig({
    presets,
    presetId: id,
    ...(harness ? { harness } : {}),
    ...(overlay ? { harnessPreset: overlay } : {}),
  })
  if (values.json) {
    process.stdout.write(JSON.stringify(resolution, null, 2) + "\n")
    return 0
  }
  process.stdout.write(`${preset.label} (${preset.id})\n`)
  for (const [axis, value] of Object.entries(resolution.config)) {
    const layer = resolution.layers[axis as keyof typeof resolution.layers] ?? "unset"
    process.stdout.write(
      `  ${axis.padEnd(16)} ${typeof value === "string" ? value : JSON.stringify(value)}  [${layer}]\n`,
    )
  }
  return 0
}

async function add(args: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args],
    strict: true,
    allowPositionals: true,
    options: {
      label: { type: "string" },
      harness: { type: "string" },
      adapter: { type: "string" },
      model: { type: "string" },
      gateway: { type: "string" },
      "base-url": { type: "string" },
      profile: { type: "string" },
      posture: { type: "string" },
      "mode-id": { type: "string" },
      effort: { type: "string" },
      context: { type: "string" },
      tag: { type: "string", multiple: true },
      extends: { type: "string", multiple: true },
      "default-for": { type: "string" },
      "allow-list": { type: "string", multiple: true },
      "block-list": { type: "string", multiple: true },
    },
  })
  const id = positionals[0]
  if (!id || positionals.length > 1) return missingId("add")
  if (!values.label) {
    process.stderr.write("agentproto preset add: --label is required.\n")
    return 2
  }
  if (values["base-url"] && !values.gateway) {
    process.stderr.write("agentproto preset add: --base-url requires --gateway.\n")
    return 2
  }
  if (values.posture && values["mode-id"]) {
    process.stderr.write("agentproto preset add: --posture and --mode-id are mutually exclusive.\n")
    return 2
  }
  const preset: UserPreset = {
    id,
    label: values.label,
    ...((): { harness?: string } => {
      const harness = harnessFlag(values, "agentproto preset add")
      return harness ? { harness } : {}
    })(),
    ...(values.model ? { model: values.model } : {}),
    ...(values.gateway
      ? { route: { gateway: values.gateway, ...(values["base-url"] ? { baseUrl: values["base-url"] } : {}) } }
      : {}),
    ...(values.profile ? { access: { profileRef: values.profile } } : {}),
    ...(values.posture ? { posture: values.posture as UserPreset["posture"] } : {}),
    ...(values["mode-id"] ? { posture: { harnessModeId: values["mode-id"] } } : {}),
    ...(values.effort ? { effort: values.effort as UserPreset["effort"] } : {}),
    ...(values.context ? { contextProfile: values.context } : {}),
    ...(values.tag?.length ? { tags: values.tag } : {}),
    ...(values.extends?.length ? { extends: values.extends } : {}),
    ...(values["default-for"] ? { defaultFor: values["default-for"] } : {}),
    ...(values["allow-list"]?.length || values["block-list"]?.length
      ? {
          modelPolicy: {
            ...(values["allow-list"]?.length ? { allow: values["allow-list"] } : {}),
            ...(values["block-list"]?.length ? { block: values["block-list"] } : {}),
          },
        }
      : {}),
  }
  try {
    await saveUserPreset(preset)
  } catch (error) {
    process.stderr.write(`agentproto preset add: ${error instanceof Error ? error.message : String(error)}\n`)
    return 2
  }
  process.stdout.write(`Saved preset "${id}".\n`)
  return 0
}

async function remove(args: readonly string[]): Promise<number> {
  const { positionals } = parseArgs({ args: [...args], strict: true, allowPositionals: true })
  const id = positionals[0]
  if (!id || positionals.length > 1) return missingId("delete")
  let deleted: boolean
  try {
    deleted = await deleteUserPreset(id)
  } catch (error) {
    process.stderr.write(`agentproto preset delete: ${error instanceof Error ? error.message : String(error)}\n`)
    return 2
  }
  if (!deleted) {
    process.stderr.write(`agentproto preset delete: no preset "${id}".\n`)
    return 1
  }
  process.stdout.write(`Deleted preset "${id}".\n`)
  return 0
}

function missingId(command: "add" | "show" | "resolve" | "delete"): number {
  process.stderr.write(`agentproto preset ${command}: expected exactly one preset id.\n`)
  return 2
}
