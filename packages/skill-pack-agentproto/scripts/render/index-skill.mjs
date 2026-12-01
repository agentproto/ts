import { finish } from "./text.mjs"

/**
 * The `ap-tool-index` SKILL.md.
 * @param {object} input
 * @param {Array} input.families      family docs
 * @param {{tools: Array}} input.surface
 * @param {Record<string,string>} [input.claims]  family -> dedicated skill name
 */
export function renderIndexSkill({ families, claims = {} }) {
  const lines = [
    "---",
    "name: ap-tool-index",
    "description: Find the right agentproto daemon tool before guessing a name. Index of every documented tool family (desktop chats, sessions, reviews, apps, tunnels, accounts and more) with a reference page per family. Open it for any agentproto need not covered by another skill.",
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
  return finish(lines)
}
