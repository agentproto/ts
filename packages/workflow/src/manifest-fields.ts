/**
 * Manifest-level field policy for AIP-15 (orchestration only).
 *
 * A WORKFLOW.md carries no execution context: the runner, secrets and egress
 * of a run live in the DRIVER of each tool step (AIP-30 / AIP-17 / AIP-19).
 * Two groups of top-level fields follow from that:
 *
 *  - removed: `code`, `run`, `runner`, `secrets`, `network` are rejected,
 *    with a message naming the DRIVER field to use instead;
 *  - deprecated: `entry`, `runtime`, `requires` are still accepted during the
 *    deprecation window, with a warning that says where to move the content.
 */

/** Removed manifest field → where its content goes now. */
export const REMOVED_MANIFEST_FIELDS: Readonly<Record<string, string>> = {
  code: "the DRIVER of the tool step that needs it (driver.code)",
  run: "the DRIVER of the tool step that needs it (driver.run)",
  runner: "the DRIVER of the tool step that needs it (driver.runner)",
  secrets: "the DRIVER of the tool step that needs them (driver.auth.ref, a SECRETS.md)",
  network: "the DRIVER of the tool step that needs it (driver.network.egress)",
}

/** Deprecated manifest field → what to do with it. */
export const DEPRECATED_MANIFEST_FIELDS: Readonly<Record<string, string>> = {
  entry:
    "orchestration lives in the manifest's steps; step bodies live in each step's TOOL.md and DRIVER. Drop 'entry' once the steps are declared in the manifest",
  runtime:
    "move the runner, env and network settings to the DRIVER of each tool step (driver.runner, driver.auth.ref, driver.network.egress)",
  requires:
    "nothing in it is applied at the workflow level. Move env and secrets to driver.auth.ref and network to driver.network.egress on the DRIVER of each tool step, fs.read to inputsFiles and fs.write to outputsFiles, and drop tools (the steps' tool references already name them)",
}

function presentKeys(data: unknown, keys: readonly string[]): string[] {
  if (data === null || typeof data !== "object") return []
  return keys.filter(
    (k) => Object.prototype.hasOwnProperty.call(data, k) && (data as Record<string, unknown>)[k] !== undefined,
  )
}

/**
 * Error messages for every removed field present at the manifest level (one
 * per field). An empty array means the manifest is orchestration only.
 */
export function removedManifestFieldErrors(data: unknown): string[] {
  return presentKeys(data, Object.keys(REMOVED_MANIFEST_FIELDS)).map(
    (k) =>
      `'${k}' is not allowed on a WORKFLOW.md (it is orchestration only); put it in ${REMOVED_MANIFEST_FIELDS[k]}`,
  )
}

/** Warning messages for every deprecated field present at the manifest level. */
export function deprecatedManifestFieldWarnings(data: unknown): string[] {
  return presentKeys(data, Object.keys(DEPRECATED_MANIFEST_FIELDS)).map(
    (k) => `'${k}' is deprecated on a WORKFLOW.md: ${DEPRECATED_MANIFEST_FIELDS[k]}`,
  )
}
