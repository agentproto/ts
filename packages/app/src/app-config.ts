/**
 * Helpers for the `data.config` declaration (AIP-53), the
 * "example followed, real config ignored" rule.
 *
 * `data.config` is the `{ example, file }` pair the canonical APP schema
 * defines: `example` is tracked in the app's code dir, `file` is the real
 * config resolved in the data dir (seeded from the example on first
 * initialization, never committed). Both must be app-relative paths: no
 * absolute path and no `..` segment, exactly the schema's pattern, so a
 * resolver can never escape the code or data root.
 */

/** The canonical AIP-53 `data.config.example` / `.file` pattern: relative,
 *  non-empty, no leading slash, no `..` path segment, no trailing space. */
export const APP_RELATIVE_FILE_PATTERN =
  /^(?![\\/])(?!(?:.*[/\\])?\.\.(?:[/\\]|$)).+\S$/;

/** Whether `value` is a safe app-relative file path (see
 *  {@link APP_RELATIVE_FILE_PATTERN}). */
export function isSafeAppRelativePath(value: string): boolean {
  return APP_RELATIVE_FILE_PATTERN.test(value);
}
