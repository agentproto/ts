import { finish, firstSentence, formatField, schemaFields, trimBlock } from "./text.mjs"

function profilesLine(profiles) {
  const list = [...(profiles ?? [])]
  if (list.length === 1 && list[0] === "full") return "MCP profiles: full only"
  if (list.length === 0) return "MCP profiles: none"
  return `MCP profiles: ${list.join(", ")}`
}

function toolLines(name, doc, surfaceTool, level) {
  const h = "#".repeat(level)
  const out = [`${h} \`${name}\``, ""]
  out.push(`- Effect: ${doc.effect}`)
  out.push(`- ${profilesLine(surfaceTool.profiles)}`)
  out.push(`- ${firstSentence(surfaceTool.description)}`)
  const { required, optional, deprecated } = schemaFields(surfaceTool.inputSchema)
  for (const [label, list] of [["Required fields", required], ["Optional fields", optional]]) {
    if (list.length === 0) out.push(`- ${label}: none`)
    else {
      out.push(`- ${label}:`)
      for (const f of list) out.push(`  - ${formatField(f)}`)
    }
  }
  if (deprecated.length) {
    out.push(`- Deprecated fields (do not use): ${deprecated.map((f) => `\`${f.name}\``).join(", ")}`)
  }
  out.push(`- Returns: ${doc.returns}`)
  if (doc.humanGate) {
    out.push(`- Human gate (${doc.humanGate.when}): ${doc.humanGate.action}`)
  }
  out.push("")
  out.push("Examples:")
  for (const ex of doc.examples) {
    out.push("")
    out.push(`**${ex.label}**`)
    out.push("")
    out.push("```json")
    out.push(JSON.stringify({ tool: name, args: ex.args }, null, 2))
    out.push("```")
    out.push("")
    out.push(`Outcome: ${ex.outcome}`)
  }
  if (doc.pitfalls?.length) {
    out.push("")
    out.push("Pitfalls:")
    for (const p of doc.pitfalls) out.push(`- ${p}`)
  }
  out.push("")
  out.push(`Details: call \`tool_help\` with \`{"name": "${name}"}\`.`)
  return out
}

function familyBody(doc, surface, level) {
  const byName = new Map(surface.tools.map((t) => [t.name, t]))
  const lines = []
  lines.push(`Workflow:`)
  lines.push("")
  doc.workflow.forEach((s, i) => lines.push(`${i + 1}. ${s}`))
  lines.push("")
  for (const name of Object.keys(doc.tools).sort()) {
    const surfaceTool = byName.get(name)
    if (!surfaceTool) throw new Error(`family "${doc.family}" documents "${name}", absent from the tool surface`)
    lines.push(...toolLines(name, doc.tools[name], surfaceTool, level), "")
  }
  if (doc.cliCommands?.length) {
    lines.push("CLI commands:", "")
    for (const c of doc.cliCommands) lines.push(`- \`${c.command}\`: ${c.note}`)
    lines.push("")
  }
  return lines
}

/** The text a `<!-- tools:<family> -->` marker becomes (no trailing newline). */
export function renderFamilyBlock(doc, surface, { headingLevel = 3 } = {}) {
  return trimBlock(familyBody(doc, surface, headingLevel))
}

/** `reference/<family>.md`: the same content as a standalone page. */
export function renderReferencePage(doc, surface) {
  const lines = [`# ${doc.title}`, "", doc.summary, "", "When to use:", ""]
  for (const w of doc.whenToUse) lines.push(`- ${w}`)
  lines.push("")
  lines.push(...familyBody(doc, surface, 2))
  if (doc.seeAlso?.length) lines.push(`See also: ${doc.seeAlso.map((s) => `\`${s}\``).join(", ")}`)
  return finish(lines)
}
