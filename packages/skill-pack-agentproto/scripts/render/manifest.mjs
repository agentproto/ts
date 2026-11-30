/**
 * Derived manifest: keep the order of `manifest.skills`, append skills found in
 * `src/skills/` but missing from the list (alphabetical), then `ap-tool-index`.
 */
export function deriveManifest(manifest, sourceSkills, indexName = "ap-tool-index") {
  const listed = manifest.skills.filter((s) => s !== indexName)
  const known = new Set(listed)
  const added = [...new Set(sourceSkills)]
    .filter((s) => !known.has(s) && s !== indexName)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  return { ...manifest, skills: [...listed, ...added, indexName] }
}
