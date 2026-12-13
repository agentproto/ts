/**
 * Format of a tool family doc: the hand-written half of the generated skill
 * reference. Pure data: this module and its siblings import only a TYPE from
 * the generated name list, never the runtime.
 *
 * What a doc does NOT carry, because the generator reads it elsewhere: the
 * tool description and fields (the real zod schema), the MCP profiles that
 * expose a tool (`profilesExposingTool`), and the dedicated skill name (a skill
 * claims a family with a marker).
 */
import type { DaemonToolName } from "../tools/daemon-tool-names.generated.js"

export type ToolEffect = "read" | "write" | "external"

export interface ToolExample {
  /** The case this example shows. */
  label: string
  /** Arguments exactly as a caller sends them. Validated by the real zod schema. */
  args: Record<string, unknown>
  /** What the call returns or leaves behind. */
  outcome: string
}

export interface ToolHumanGate {
  /** The condition, e.g. "when `app` is `claude`". */
  when: string
  /** The exact gesture the human must make. */
  action: string
}

export interface ToolDoc {
  effect: ToolEffect
  /** At least one; several when the tool has several modes. */
  examples: readonly [ToolExample, ...ToolExample[]]
  /** Output fields useful for the next call. */
  returns: string
  /** At most 5 sentences the schema does not say. */
  pitfalls?: readonly string[]
  humanGate?: ToolHumanGate
  /** Related AIP numbers. */
  aip?: readonly number[]
}

export interface CliCommandDoc {
  /** Top-level CLI verb; must exist. */
  verb: string
  /** Full command line, starts with `agentproto <verb>`. */
  command: string
  note: string
}

export interface ToolFamilyDoc {
  /** Short id, always declared (never derived from a tool name prefix). */
  family: string
  title: string
  /** One sentence: what the family lets you do. Feeds the index. */
  summary: string
  /** 2 to 4 triggers in plain language. */
  whenToUse: readonly string[]
  /** 2 to 5 steps: call order, and which id flows from one call to the next. */
  workflow: readonly string[]
  cliCommands: readonly CliCommandDoc[]
  /** Other families or skills. */
  seeAlso: readonly string[]
  /** One entry per tool of the family. Keys are typed: a typo does not compile. */
  tools: { readonly [K in DaemonToolName]?: ToolDoc }
}

/** Identity helper that keeps tool keys typed on `DaemonToolName`. */
export function defineToolFamilyDoc(doc: ToolFamilyDoc): ToolFamilyDoc {
  return doc
}
