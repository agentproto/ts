import { readFrontMatter } from "@agentproto/manifest/front-matter"
import { validateSecretsV2, type SecretsFrontmatterV2 } from "./schema.js"

export interface SecretsV2Manifest {
  frontmatter: SecretsFrontmatterV2
  body: string
}

/** Parse a SECRETS.md that declares `schema: secrets/v2`. Throws on anything else. */
export function parseSecretsV2Manifest(source: string): SecretsV2Manifest {
  const parsed = readFrontMatter(source)
  if (Object.keys(parsed.data).length === 0) {
    throw new Error("parseSecretsV2Manifest: missing or empty frontmatter")
  }
  if ((parsed.data as { schema?: unknown }).schema !== "secrets/v2") {
    throw new Error("parseSecretsV2Manifest: frontmatter does not declare `schema: secrets/v2`")
  }
  return { frontmatter: validateSecretsV2(parsed.data), body: parsed.content }
}
