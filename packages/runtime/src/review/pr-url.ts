/** One PR, one url. Pure (no I/O), so the activity projection can use it. */

/**
 * The canonical form of a PR url: the url cut right after `/pull/<n>`
 * (GitHub) or `/merge_requests/<n>` (GitLab), dropping any trailing path
 * (`/checks`, `/files`), query or fragment (`#issuecomment-…`). Text that
 * holds no such segment comes back trimmed and otherwise unchanged.
 *
 * A session that pastes a link to a PR comment or to its checks tab is still
 * talking about the same PR; without this, each variant was recorded as a
 * PR of its own and projected under the same activity id as the real one.
 */
export function canonicalPrUrl(url: string): string {
  const trimmed = url.trim()
  const m = /^(.*?\/(?:pull|merge_requests)\/\d+)(?:[/?#].*)?$/.exec(trimmed)
  return m ? m[1]! : trimmed
}
