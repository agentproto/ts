/**
 * Secret-safe rendering of a URL-ish config value for logs and error messages.
 *
 * The hard case is a value that does NOT parse — exactly the case the
 * "invalid URL" config warnings report. There is no parsed form to rebuild
 * from, so a naive `"${value}"` prints the userinfo and query of strings like
 * `postgres://user:pass@host`, `postgres:user:pass@host` (no `//`), or a bare
 * `user:pass@host`.
 *
 * INVARIANT: no secret is ever revealed, and none is moved into another
 * position. The output never contains a userinfo segment, never contains a
 * query/fragment, and never renders a query, path or userinfo token as the
 * HOSTNAME (the bug that turned `http://host%zz/v1?api_key=@secret` into
 * `http://secret/`).
 *
 * The rule, in one sentence: an `@` is a userinfo delimiter ONLY where a
 * userinfo can legally be — the authority, i.e. after an optional `scheme://`,
 * before any `/`, `?` or `#`.
 *
 * That single rule decides every case:
 *   `//user:pass@host`      → authority `user:pass@host` → strip → `host`
 *   `postgres:user:pass@host` (no `//`) → authority `user:pass@host` → `host`
 *   `user:pass@host`        → no scheme, authority `user:pass@host` → `host`
 *   `http://host/v1?x=@y`   → authority `host`; `@y` is in the query → dropped
 *   `http://host/a@b/v1`    → authority `host`; `@` is in the path → kept
 *
 * Secrets are dropped, never relocated. When in doubt the output is the
 * authority alone (`scheme//host[:port]`), which cannot carry a secret.
 */
/** True when an authority segment looks like `host` or `host:port` (a hostname
 *  cannot contain ':' except as a port separator, and a port is numeric).
 *  `user:SECRET` is therefore NOT host-shaped; `127.0.0.1:8080` is. */
function looksLikeHostPort(authority: string): boolean {
  if (!authority) return false;
  // Bracketed IPv6 literal, optionally with a port.
  if (/^\[[0-9a-fA-F:]+\](:\d+)?$/.test(authority)) return true;
  const parts = authority.split(':');
  if (parts.length === 1) return parts[0]!.length > 0;
  if (parts.length !== 2) return false;
  return parts[0]!.length > 0 && /^\d+$/.test(parts[1]!);
}

export function redactUrl(value: string): string {
  const trimmed = value.trim();

  // 1. Split off an optional scheme. `scheme:` is the leading token before any
  //    '/', '?' or '#', and only counts as a scheme if it looks like one.
  let scheme = '';
  let rest = trimmed;
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(rest);
  if (schemeMatch) {
    scheme = schemeMatch[1]! + ':';
    rest = rest.slice(schemeMatch[0].length);
  }

  const authorityForm = rest.startsWith('//');
  if (authorityForm) rest = rest.slice(2);

  // 2. The authority is everything up to the first delimiter. Everything else
  //    is tail: path, then (dropped) query and fragment.
  const authorityEnd = rest.search(/[/?#]/);
  let authority = authorityEnd === -1 ? rest : rest.slice(0, authorityEnd);
  const tailStart = authorityEnd === -1 ? rest.length : authorityEnd;
  const rawTail = rest.slice(tailStart);

  // 3. Strip userinfo: everything up to and including the LAST '@' IN THE
  //    AUTHORITY. A password may itself contain ':' or '@'.
  const lastAt = authority.lastIndexOf('@');
  if (lastAt !== -1) authority = authority.slice(lastAt + 1);

  // 4. Validate what REMAINS, whatever was stripped. An authority that still
  //    looks like `user:secret` is secret-shaped, not a host, and must never be
  //    printed — `http://foo@user:secret/v1` leaves exactly that after the
  //    strip, and `postgres:foo@user:secret` leaves it with no '@' at all. The
  //    check therefore runs on the post-strip value, not behind `lastAt === -1`
  //    (which skipped every value that HAD a delimiter).
  if (authority.includes(':') && !looksLikeHostPort(authority)) {
    return scheme;
  }

  // 4. Tail: keep the path, drop query and fragment (never printable, and the
  //    parsed form never carried them).
  const path = rawTail.replace(/[?#].*$/, '');

  const redacted = `${scheme}${authorityForm ? '//' : ''}${authority}${path}`;

  // 5. Canonical form when the ALREADY-REDACTED text parses. Parsing the
  //    original here is what promoted a query secret into the hostname.
  try {
    const parsed = new URL(redacted);
    if (parsed.hostname) return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
  } catch {
    // Keep the textual form.
  }
  return redacted;
}
