/**
 * `tool_help` — the read side of the "schema is a contract, not the manual"
 * split (see `tool-help.ts`). A slimmed tool/field description ends with a
 * pointer like `Details: tool_help {name:"agent_start"}`; this is that call.
 *
 * Always-on (see `DEFAULT_ALWAYS_ON_TOOLS` in index.ts) and deliberately
 * tiny itself — the whole point is that a session doesn't pay for every
 * tool's long-form docs just to have this one available.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { z } from "zod"
import { getToolFamilyHelp, isKnownDaemonTool, unknownToolHelpMessage } from "./tool-help-family.js"
import { extractHelpSection, getToolHelp } from "./tool-help.js"
import { profilesExposingTool, type ToolProfileName } from "./tool-profiles.js"

export interface RegisterToolHelpOptions {
  /** Profiles active on this `/mcp` surface. When set and none of them
   *  exposes the requested tool, the answer names the profiles that do.
   *  Absent / `full` means the whole surface is active. */
  activeProfiles?: readonly ToolProfileName[]
}

function profileNote(name: string, activeProfiles: readonly ToolProfileName[] | undefined): string {
  if (!activeProfiles || activeProfiles.length === 0 || activeProfiles.includes("full")) return ""
  const exposing = profilesExposingTool(name)
  if (exposing.length === 0) return ""
  const active = new Set(activeProfiles)
  if (exposing.some(profile => active.has(profile))) return ""
  return (
    `\n\nNot in the active profile (${activeProfiles.join(",")}). ` +
    `Exposed by: ${exposing.join(", ")}.`
  )
}

export function registerToolHelpTool(server: McpServer, options: RegisterToolHelpOptions = {}): void {
  server.tool(
    "tool_help",
    "Long-form documentation for a tool — edge cases, field interactions, " +
      "examples that don't fit in its short schema description. Read-only.",
    {
      name: z.string().min(1).describe("Tool name, e.g. 'agent_start'."),
      topic: z
        .string()
        .optional()
        .describe("Optional `##` section heading within the doc to return instead of the full text."),
    },
    async ({ name, topic }) => {
      const doc = getToolHelp(name)
      if (!doc) {
        const family = getToolFamilyHelp(name)
        if (family) {
          const section = topic ? extractHelpSection(family, topic) : undefined
          const note = topic && !section ? `"${name}" has no "${topic}" section. Returning the full doc instead.\n\n` : ""
          return {
            content: [
              { type: "text", text: note + (section ?? family) + profileNote(name, options.activeProfiles) },
            ],
          }
        }
        return {
          content: [
            {
              type: "text",
              text: unknownToolHelpMessage(name) + profileNote(name, options.activeProfiles),
            },
          ],
          isError: !isKnownDaemonTool(name),
        }
      }
      if (!topic) {
        return {
          content: [{ type: "text", text: doc + profileNote(name, options.activeProfiles) }],
        }
      }

      const section = extractHelpSection(doc, topic)
      if (!section) {
        return {
          content: [
            {
              type: "text",
              text:
              `"${name}" has no "${topic}" section. Returning the full doc instead.\n\n` +
              doc +
              profileNote(name, options.activeProfiles),
            },
          ],
        }
      }
      return {
        content: [{ type: "text", text: section + profileNote(name, options.activeProfiles) }],
      }
    },
  )
}
