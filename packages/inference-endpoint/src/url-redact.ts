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
/**
 * True when the authority is a well-formed host we are willing to print.
 *
 * This is a POSITIVE check on purpose: rather than trying to recognise the
 * dangerous shapes (`user:secret`, a stray `@query`), we only accept an
 * authority that is unambiguously a hostname, and render nothing else. That is
 * what stops the endless regressions where a check was gated on some symptom
 * (has a ':', has an '@' …) and the next malformed value slipped past.
 *
 * Accepted: a bracketed IPv6 literal with optional port, or a DNS hostname /
 * IPv4 label with optional numeric port, drawn from a conservative character
 * set and with a well-formed percent-encoding if any.
 */
function isPrintableHost(authority: string): boolean {
  if (!authority) return false;
  // Bracketed IPv6, optionally with a port.
  if (/^\[[0-9a-fA-F:.]+\](:\d{1,5})?$/.test(authority)) return true;
  const m = /^([A-Za-z0-9._~-]+)(:(\d{1,5}))?$/.exec(authority);
  if (!m) return false;
  const host = m[1]!;
  if (host.length === 0) return false;
  // A bare '%' or an incomplete escape is a malformed URL, not a host: those
  // are exactly the values a userinfo strip can leave behind.
  let percentCount = 0;
  for (const ch of host) if (ch === '%') percentCount += 1;
  const validEscapes = (host.match(/%[0-9A-Fa-f]{2}/g) ?? []).length;
  if (percentCount !== validEscapes) return false;
  return true;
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

  // 4. Validate what REMAINS, whatever was stripped and with NO precondition
  //    on its shape: only a well-formed host may be printed. `http://foo@user:secret/v1`
  //    leaves `user:secret`, `http://foo@secret%zz/v1` leaves `secret%zz` and
  //    `http://foo@secret value/v1` leaves `secret value`; none is a host, so
  //    none is printed. Gating this on `includes(':')` or on `lastAt === -1`
  //    (both previous attempts) let the next malformed shape through.
  if (!isPrintableHost(authority)) {
    // Render the scheme alone. A scheme is a fixed token, so this can never
    // carry a secret; the tail is dropped with it.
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
