/**
 * Secret-safe rendering of an untrusted URL-ish config value for logs and
 * diagnostics.
 *
 * CONTRACT — this is the whole point, and it is deliberately narrow:
 *
 *   1. If the value is a STRICTLY VALID URL (`new URL(value)` succeeds, http(s)
 *      only) AND the parsed result carries no userinfo, the output is
 *      `scheme://host[:port]/path` taken FROM THE PARSED OBJECT. The host is
 *      the one the runtime itself validated, not one recovered by our own
 *      string surgery.
 *   2. Otherwise the output is the SCHEME alone if the value starts with a
 *      recognised `scheme:`, else `<invalid-url>`. The scheme is a fixed token
 *      from a closed set, so it cannot carry a secret.
 *
 * Why this shape: six successive reviews each broke a "smart" textual redactor
 * (`lastAt === -1`, `includes(':')`, then port/IPv6 validation) because every
 * repaired shape licensed printing an authority that our own regex had
 * reconstructed. A reconstructed authority is *attacker-controlled text*, so
 * any bug in the reconstruction prints a secret. Emitting an authority ONLY
 * when the platform parser vouched for the URL, and nothing at all otherwise,
 * removes the class: there is no code path that prints an unvalidated
 * authority.
 *
 * The query and fragment are dropped in both branches: a query can carry a key
 * (`?api_key=…`). The PATH is kept — `scheme://host[:port]/path` is the
 * contract — but only in the parser-validated branch, where the path comes from
 * `parsed.pathname` of a URL `new URL` accepted. In the fallback branch nothing
 * but the scheme (or `<invalid-url>`) is emitted, path included. The diagnostic
 * value of a logged endpoint is its scheme, its host and the endpoint ID the
 * caller adds; nothing here needs the secret-bearing parts.
 *
 * Callers should prefer passing a stable identifier (endpoint id / provider
 * name) alongside this output; nothing here is needed to make a log line
 * useful.
 */

/** Schemes we are willing to echo back. A closed set: an arbitrary token from
 *  the input is not printed, even as a "scheme". */
const PRINTABLE_SCHEMES = new Set(['http:', 'https:', 'postgres:', 'postgresql:', 'mysql:', 'redis:', 'ftp:', 'ftps:', 'ws:', 'wss:', 'file:', 'ssh:']);

export const INVALID_URL_PLACEHOLDER = '<invalid-url>';

export function redactUrl(value: string): string {
  const trimmed = value.trim();

  if (!trimmed) return INVALID_URL_PLACEHOLDER;

  // Branch 1: the platform parser accepts it. http(s) only — those are the
  // only schemes this gateway ever talks to, and `new URL` normalises the rest
  // in ways that make the authority non-obvious.
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      if (parsed.username || parsed.password) return parsed.protocol; // never echo userinfo
      // `host` is parser-produced and includes the port only when valid.
      return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
    }
  } catch {
    // Fall through to the scheme-only branch.
  }

  // Branch 2: not a valid http(s) URL (or any URL). Echo only a scheme from the
  // closed set, else the placeholder.
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(trimmed);
  if (schemeMatch) {
    const scheme = `${schemeMatch[1]!.toLowerCase()}:`;
    if (PRINTABLE_SCHEMES.has(scheme)) return scheme;
  }
  return INVALID_URL_PLACEHOLDER;
}
