import { finish, firstSentence } from "./text.mjs"

/**
 * The `ap-tool-index` SKILL.md.
 * @param {object} input
 * @param {Array} input.families      family docs
 * @param {{tools: Array}} input.surface
 * @param {readonly string[]} input.legacy   tool names without a doc
 * @param {Record<string,string>} [input.claims]  family -> dedicated skill name
 */
export function renderIndexSkill({ families, surface, legacy, claims = {} }) {
  const byName = new Map(surface.tools.map((t) => [t.name, t]))
  const lines = [
    "---",
    "name: ap-tool-index",
    "description: Find the right agentproto daemon tool before guessing a name. Index of every documented tool family (desktop chats, sessions, reviews, apps, tunnels, accounts and more) with a reference page per family, plus the tools not yet documented. Open it for any agentproto need not covered by another skill.",
    "---",
    "",
    "# Tool index",
    "",
    "One line per documented family. Open the reference page for the tools, example calls and pitfalls.",
    "",
  ]
  for (const f of [...families].sort((a, b) => a.family.localeCompare(b.family))) {
    const skill = claims[f.family]
    const tail = skill ? ` Dedicated skill: \`${skill}\`.` : ""
    lines.push(`- **${f.family}**: ${f.summary} [reference](reference/${f.family}.md).${tail}`)
  }
  lines.push("", "## Not yet documented", "")
  const names = [...legacy].sort()
  if (names.length === 0) lines.push("None.")
  for (const n of names) {
    const t = byName.get(n)
    if (!t) throw new Error(`legacy tool "${n}" is absent from the tool surface`)
    lines.push(`- \`${n}\`: ${firstSentence(t.description)}`)
  }
  return finish(lines)
}
