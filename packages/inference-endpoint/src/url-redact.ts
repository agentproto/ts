/**
 * Secret-safe rendering of an upstream/config URL for logs and error messages.
 *
 * The hard case is a URL that does NOT parse — exactly the case the pre-existing
 * "invalid URL" warnings report. There is no parsed form to rebuild from, so a
 * naive `"${value}"` prints the userinfo and query of a string like
 * `postgres://user:pass@host` or `http://user:secret@host/v1?api_key=…`.
 *
 * Two layers, in order:
 *  1. drop userinfo (`//user:pass@` → `//`) and the query/fragment from the raw
 *     string textually, so they never reach the output whatever the scheme;
 *  2. if it still parses, rebuild from the parsed parts (scheme/host/port/path)
 *     as {@link sanitizedUpstreamUrl} does.
 *
 * Used by model-probe.ts's probe warnings and by the config-load warnings in
 * providers.ts / endpoints.ts.
 */
export function redactUrl(value: string): string {
  let redacted = value.trim();
  // Strip any userinfo: scheme://userinfo@host → scheme://host. Anchored on the
  // '//' so it cannot eat the scheme, and greedy up to the LAST '@' before the
  // first '/' after the authority (a ':' or '@' can legitimately appear in a
  // password).
  redacted = redacted.replace(/^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^/?#]*@/, '$1');
  // Strip query and fragment.
  redacted = redacted.replace(/[?#].*$/, '');
  // If the survivors parse, prefer the canonical parsed form.
  try {
    const parsed = new URL(redacted);
    if (parsed.hostname) {
      const port = parsed.port ? `:${parsed.port}` : '';
      return `${parsed.protocol}//${parsed.hostname}${port}${parsed.pathname}`;
    }
  } catch {
    // Fall through to the textually-redacted string.
  }
  return redacted;
}
