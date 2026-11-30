/**
 * Long-form MCP tool documentation, read from `docs/mcp-tools/<name>.md`.
 *
 * The schema `description` on a tool/field is a contract: what it does, and
 * the one rule that prevents a wrong call — kept short so `tools/list` stays
 * cheap. Everything else (edge cases, interactions with other fields,
 * examples, history) lives here instead, fetched on demand by the `tool_help`
 * MCP tool (`tool-help-mcp.ts`) and the `agentproto help <tool>` CLI verb
 * (`packages/cli/src/commands/help.ts`) — both call the two functions below,
 * so the markdown file is the single source both surfaces read.
 *
 * `docs/mcp-tools/` sits at the PACKAGE root (a sibling of `src`/`dist`, not
 * the repo-level `docs/`) so it ships inside the published npm tarball —
 * see the `files` array in `package.json`. Resolved relative to this
 * module's own directory rather than by package name: whether this code is
 * running from `src` (vitest, no build) or `dist` (built/published), the
 * module's directory is always a direct child of the package root, so one
 * `..` reaches it either way — no `require.resolve` needed.
 */

import { existsSync, readFileSync, readdirSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { DAEMON_TOOL_NAMES } from "./daemon-tool-names.generated.js"
import { TOOL_FAMILY_DOCS } from "./tool-docs/index.js"
import { profilesExposingTool } from "./tool-profiles.js"

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const helpDir = join(packageRoot, "docs", "mcp-tools")

const cache = new Map<string, string | undefined>()

/** Full markdown help text for `name`, or `undefined` when no doc exists. */
export function getToolHelp(name: string): string | undefined {
  if (cache.has(name)) return cache.get(name)
  const path = join(helpDir, `${name}.md`)
  const content = existsSync(path) ? readFileSync(path, "utf8") : undefined
  cache.set(name, content)
  return content
}

/** Every tool name with a help doc available — for a "did you mean" list. */
export function listToolHelpTopics(): string[] {
  if (!existsSync(helpDir)) return []
  return readdirSync(helpDir)
    .filter(f => f.endsWith(".md"))
    .map(f => f.slice(0, -".md".length))
    .sort()
}

/** Extract a `## <topic>` section (case-insensitive) up to the next `##`
 *  heading — shared by the `tool_help` MCP tool and the `agentproto help`
 *  CLI verb so both slice a doc identically. `undefined` when no section
 *  with that heading exists. */
export function extractHelpSection(doc: string, topic: string): string | undefined {
  const lines = doc.split("\n")
  const start = lines.findIndex(l => l.trim().toLowerCase() === `## ${topic}`.toLowerCase())
  if (start === -1) return undefined
  const rest = lines.slice(start + 1)
  const end = rest.findIndex(l => l.startsWith("## "))
  return [lines[start], ...(end === -1 ? rest : rest.slice(0, end))].join("\n").trim()
}

/** Most close names an unknown-tool answer lists. */
export const MAX_TOOL_SUGGESTIONS = 10

/** Levenshtein distance, two-row. */
function editDistance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    const cur = [i]
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(
        (prev[j] ?? 0) + 1,
        (cur[j - 1] ?? 0) + 1,
        (prev[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1),
      )
    }
    prev = cur
  }
  return prev[b.length] ?? 0
}

/** At most `limit` known tool names close to `name` (substring match or small
 *  edit distance), closest first. Never the whole list. */
export function suggestToolNames(name: string, limit = MAX_TOOL_SUGGESTIONS): string[] {
  const q = name.toLowerCase()
  const known = new Set<string>([...DAEMON_TOOL_NAMES, ...listToolHelpTopics()])
  const threshold = Math.max(2, Math.floor(q.length / 3))
  const scored: Array<{ tool: string; score: number }> = []
  for (const tool of known) {
    const t = tool.toLowerCase()
    const distance = editDistance(q, t)
    const related = q.length >= 3 && (t.includes(q) || q.includes(t))
    if (related) scored.push({ tool, score: Math.min(distance, threshold) - 0.5 })
    else if (distance <= threshold) scored.push({ tool, score: distance })
  }
  return scored
    .sort((x, y) => x.score - y.score || x.tool.localeCompare(y.tool))
    .slice(0, limit)
    .map(entry => entry.tool)
}

/** Short answer for a name with neither a long doc nor a family doc. */
export function unknownToolHelpMessage(name: string): string {
  const close = suggestToolNames(name)
  return (
    `No help doc for "${name}". ` +
    (close.length > 0 ? `Close names: ${close.join(", ")}. ` : "No close tool name. ") +
    "The `ap-tool-index` skill lists every tool by family."
  )
}

/** Family doc rendered for one tool, or `undefined` when no family documents it. */
export function getToolFamilyHelp(name: string): string | undefined {
  for (const family of TOOL_FAMILY_DOCS) {
    const doc = (family.tools as Record<string, (typeof family.tools)[keyof typeof family.tools]>)[name]
    if (!doc) continue
    const lines: string[] = [`# ${name}`, "", `Family: ${family.title} (\`${family.family}\`). Effect: ${doc.effect}.`, ""]
    lines.push("## Workflow", ...family.workflow.map((step, i) => `${i + 1}. ${step}`), "")
    lines.push("## Examples")
    for (const ex of doc.examples) {
      lines.push(
        `- ${ex.label}`,
        "  ```json",
        `  ${JSON.stringify({ tool: name, args: ex.args })}`,
        "  ```",
        `  Outcome: ${ex.outcome}`,
      )
    }
    lines.push("", `## Returns`, doc.returns)
    if (doc.pitfalls && doc.pitfalls.length > 0) {
      lines.push("", "## Pitfalls", ...doc.pitfalls.map(p => `- ${p}`))
    }
    if (doc.humanGate) {
      lines.push("", "## Human gate", `- When: ${doc.humanGate.when}`, `- Gesture: ${doc.humanGate.action}`)
    }
    const profiles = profilesExposingTool(name)
    if (profiles.length > 0) lines.push("", "## MCP profiles", profiles.join(", "))
    return lines.join("\n").trim()
  }
  return undefined
}
