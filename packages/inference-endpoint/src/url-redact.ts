/**
 * Secret-safe rendering of a URL-ish config value for logs and error messages.
 *
 * The hard case is a value that does NOT parse — exactly the case the
 * "invalid URL" config warnings report. There is no parsed form to rebuild
 * from, so a naive `"${value}"` prints the userinfo and query of strings like
 * `postgres://user:pass@host`, `postgres:user:pass@host` (non-authority
 * schemes), or a bare `user:pass@host`.
 *
 * INVARIANT: the returned string never contains a userinfo segment — no
 * authority with `user:…@` — whatever the scheme, and whether or not `@`
 * appears before or after `?`/`#`. Secrets in a query/fragment are dropped
 * with them.
 *
 * Strategy (textual first, so malformed input is still handled):
 *  1. split the value into scheme, authority and the rest;
 *  2. in the authority, drop everything up to and including the LAST `@`
 *     (a password may itself contain `:` or `@`);
 *  3. drop `?query` and `#fragment`;
 *  4. if the result still parses, return the canonical `scheme//host:port/path`
 *     form; otherwise return the textually-redacted string.
 *
 * Used by model-probe.ts's probe warnings and by the config-load warnings in
 * providers.ts / endpoints.ts.
 */
export function redactUrl(value: string): string {
  let rest = value.trim();

  // 1. Scheme. `scheme:` may be followed by `//` (authority form, e.g. http://)
  //    or not (e.g. `postgres:user:pass@host`, `mailto:a@b`).
  let scheme = '';
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*:)/.exec(rest);
  if (schemeMatch) {
    scheme = schemeMatch[1]!;
    rest = rest.slice(scheme.length);
  }

  const hasAuthority = rest.startsWith('//');
  if (hasAuthority) rest = rest.slice(2);

  // 2. Userinfo is dropped FIRST, over the whole remainder rather than only
  //    the text before the first delimiter. The `@` may legally follow a '?'
  //    in a malformed value (`http://user:SECRET?api_key=QUERY@host/v1`), and
  //    if the split came first that '@' would be treated as path text and the
  //    secrets would survive. Everything up to and including the LAST '@' is
  //    userinfo/password (a password may itself contain ':' or '@').
  const lastAt = rest.lastIndexOf('@');
  if (lastAt !== -1) rest = rest.slice(lastAt + 1);

  // 3. Authority ends at the first '/', '?' or '#'; drop query and fragment
  //    (never printable, and the parsed form never carried them).
  const authorityEnd = rest.search(/[/?#]/);
  const authority = authorityEnd === -1 ? rest : rest.slice(0, authorityEnd);
  const tail = (authorityEnd === -1 ? '' : rest.slice(authorityEnd)).replace(/[?#].*$/, '');

  const redacted = `${scheme}${hasAuthority ? '//' : ''}${authority}${tail}`;

  // 4. Canonical form when it parses.
  try {
    const parsed = new URL(redacted);
    if (parsed.hostname) {
      const port = parsed.port ? `:${parsed.port}` : '';
      // Head, not pathname: keeps the '//' the scheme implies for the
      // authority form, and never re-introduces userinfo (parse would).
      return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
    }
  } catch {
    // Fall through to the textually-redacted string.
  }
  return redacted;
}
