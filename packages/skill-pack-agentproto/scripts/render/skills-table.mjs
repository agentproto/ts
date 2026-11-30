import { firstSentence, trimBlock } from "./text.mjs"

/** Table of skills for the master card. Input: `[{ name, description }]`. Sorted by name. */
export function renderSkillsTable(skills) {
  const rows = [...skills]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((s) => `| \`${s.name}\` | ${firstSentence(s.description).replace(/\|/g, "\\|")} |`)
  return trimBlock(["| Skill | Use it for |", "| --- | --- |", ...rows])
}
