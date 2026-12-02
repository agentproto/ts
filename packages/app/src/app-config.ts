/**
 * App config filename helpers for the `data.config` declaration (AIP-53).
 *
 * The rule is "example followed, real config ignored": the app ships a
 * committed EXAMPLE in its code dir (`config.example.json`) and reads the
 * REAL config from its data dir (`<dataDir>/config.json`). This module owns
 * the one naming convention both the install path (seeds the example) and
 * `app validate` (forbids a real config in code) must agree on.
 */

/** The config filename assumed when `data.config` is absent. */
export const DEFAULT_APP_CONFIG_FILE = "config.json" as const

/**
 * Derive the example filename from a config filename by inserting `.example`
 * before its final extension: `config.json` -> `config.example.json`,
 * `settings.prod.json` -> `settings.prod.example.json`. A name with no
 * extension (or a dotfile, whose only dot starts the basename) gets
 * `.example` appended: `config` -> `config.example`.
 */
export function appConfigExampleName(configFile: string): string {
  const slash = Math.max(configFile.lastIndexOf("/"), configFile.lastIndexOf("\\"))
  const dot = configFile.lastIndexOf(".")
  if (dot <= slash + 1) return `${configFile}.example`
  return `${configFile.slice(0, dot)}.example${configFile.slice(dot)}`
}
