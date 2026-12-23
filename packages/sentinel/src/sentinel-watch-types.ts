/**
 * What a `sentinel_watch` may ask for, checked against what the provider
 * really sends (`SentinelProviderHandle.emittedTypes`).
 *
 * A watch on a type nothing emits is stored `active` and never fires, and the
 * agent that made it tells its operator it is waiting. So a type requested by
 * the caller is checked here, before anything is created or merged:
 *
 * - a type no provider of this subject scheme can ever emit (an invented name)
 *   refuses the call (`unknown_types`);
 * - a real type this provider never sends is reported (`neverSent`), and
 *   refuses the call (`types_never_sent`) only when none of the requested types
 *   can arrive;
 * - a provider that does not declare what it emits (`emittedTypes` absent or
 *   `undefined`) makes no delivery claim: no `emits`, no `neverSent`, and no
 *   `types_never_sent`. Only names that cannot exist for the subject scheme are
 *   still refused (a `github:` subject: `pr.merged`, `github.pull_request.merged`).
 *
 * The default type set is never refused, only reported in `neverSent`.
 */

import { GITHUB_DOCUMENTED_ACTIONS } from "./sentinel-github-normalize.js"
import type { SentinelProviderHandle } from "./sentinel-providers/types.js"

/** Providers asked "who else could send this?" and "is this name real?". */
const KNOWN_PROVIDER_SLUGS: readonly string[] = ["local-gh", "webhook", "agentpush", "session"]

export type ResolveProvider = (slug: string) => Promise<SentinelProviderHandle | null>

export interface WatchTypesVerdict {
  /** What this provider sends for the subject; absent when it does not say. */
  emits?: string[]
  /** Requested (or default) types this provider never sends. */
  neverSent: string[]
  /** Set when the call must be refused. */
  refusal?: { error: "unknown_types" | "types_never_sent"; message: string }
}

/** Can one string match both `a` and `b`, where `*` is the only wildcard (any
 *  run of characters)? Exact for every pair, not just literals. */
function globsOverlap(a: string, b: string): boolean {
  const memo = new Map<number, boolean>()
  const walk = (i: number, j: number): boolean => {
    const key = i * (b.length + 1) + j
    const known = memo.get(key)
    if (known !== undefined) return known
    let r: boolean
    if (i === a.length && j === b.length) r = true
    else if (a[i] === "*") r = walk(i + 1, j) || (j < b.length && walk(i, j + 1))
    else if (b[j] === "*") r = walk(i, j + 1) || (i < a.length && walk(i + 1, j))
    else r = i < a.length && j < b.length && a[i] === b[j] && walk(i + 1, j + 1)
    memo.set(key, r)
    return r
  }
  return walk(0, 0)
}

/** True when `requested` (an exact type or a glob) can match at least one of
 *  the `emitted` types (exact names or globs). */
export function canArrive(requested: string, emitted: readonly string[]): boolean {
  return emitted.some(e => globsOverlap(requested, e))
}

/** Longest `emits` list returned as is; a longer one is summarised. */
const MAX_EMITS_LISTED = 10

/** A list short enough for a tool result: the provider's default types it
 *  really sends, then one `github.<event>.*` glob per family that sends more
 *  than its defaults ("and the other documented actions of this event"). The
 *  checks themselves always use the exact, full list. */
export function summariseEmits(emitted: readonly string[], defaults: readonly string[]): string[] {
  if (emitted.length <= MAX_EMITS_LISTED) return [...emitted]
  const shown = defaults.filter(d => emitted.includes(d))
  const family = (t: string): string => t.slice(0, t.lastIndexOf(".") + 1)
  const globs = new Set<string>()
  for (const t of emitted) if (!shown.includes(t)) globs.add(`${family(t)}*`)
  return [...shown, ...globs]
}

/** The right name for the guesses an agent makes most often, when the
 *  emitted set holds it. */
function suggestionFor(type: string, pool: readonly string[]): string | undefined {
  const t = type.toLowerCase()
  const m = /^github\.([a-z_]+)\.([a-z_]+)$/.exec(t)
  const family = m?.[1]
  const action = m?.[2] ?? t
  const candidates: Array<[boolean, string, string]> = [
    [/merge|clos/.test(action), "github.pull_request.closed", " (a merge is this type with `data.merged: true`)"],
    [
      /approv|reject|changes_requested/.test(action) || (family === undefined && /review/.test(t)),
      "github.pull_request_review.submitted", " (read `data.state`: approved, changes_requested, commented)",
    ],
    [
      family === "workflow_run" && /fail|succe|pass|finish|done|conclu/.test(action),
      "github.workflow_run.completed",
      " (read `data.conclusion`)",
    ],
    [/fail|succe|pass|finish|conclu|ci\b|check|build|status|test/.test(t), "github.check_suite.completed", " (read `data.conclusion`)"],
    [/comment/.test(t), "github.issue_comment.created", ""],
    [/push|sync|commit/.test(t), "github.pull_request.synchronize", ""],
    [/open|creat/.test(t), "github.pull_request.opened", ""],
    [/exit|end|done|finish/.test(t), "session.exited", ""],
  ]
  for (const [hit, name, note] of candidates) {
    if (hit && canArrive(name, pool)) return `${name}${note}`
  }
  return undefined
}

const list = (xs: readonly string[]): string => xs.map(x => `\`${x}\``).join(", ")

/** A requested name that no `github:` watch can ever receive, whatever source
 *  sends it: not a `github.` name at all (`pr.merged`), a glob that cannot
 *  match a string starting with `github.`, or an action GitHub does not
 *  document for one of the five events we know (`github.pull_request.merged`).
 *  Any other `github.<event>.<action>` passes: a hosted source may send it. */
export function impossibleGithubType(type: string): boolean {
  if (type.includes("*")) {
    const prefix = type.slice(0, type.indexOf("*"))
    return !(prefix.startsWith("github.") || "github.".startsWith(prefix))
  }
  if (!type.startsWith("github.")) return true
  const m = /^github\.([a-z_]+)\.(.+)$/.exec(type)
  // `github.`, `github.foo`, `github.pull_request`: no `<event>.<action>`, so
  // no event can ever carry that type.
  if (!m) return true
  const actions = m && Object.hasOwn(GITHUB_DOCUMENTED_ACTIONS, m[1]!) ? GITHUB_DOCUMENTED_ACTIONS[m[1]!] : undefined
  return actions !== undefined && !actions.includes(m![2]!)
}

/** Who else could send what: the other providers that know this subject. */
async function otherEmitters(
  resolveProvider: ResolveProvider,
  providerSlug: string,
  subject: string,
): Promise<Array<{ slug: string; emits: readonly string[] }>> {
  const others: Array<{ slug: string; emits: readonly string[] }> = []
  for (const slug of KNOWN_PROVIDER_SLUGS) {
    if (slug === providerSlug) continue
    const other = await resolveProvider(slug).catch(() => null)
    const emits = other?.emittedTypes?.(subject)
    if (emits) others.push({ slug, emits })
  }
  return others
}

/**
 * Check `explicit` (the caller's own `types`, if any) and report on the types
 * the watch carries (`stored`, else explicit, else the provider's defaults)
 * against `provider`.
 */
export async function checkWatchTypes(
  resolveProvider: ResolveProvider,
  provider: SentinelProviderHandle,
  providerSlug: string,
  subject: string,
  explicit: readonly string[] | undefined,
  stored?: readonly string[],
): Promise<WatchTypesVerdict> {
  const emitted = provider.emittedTypes?.(subject)
  if (!emitted) {
    // The provider does not say what it sends (agentpush: a hosted source), so
    // no `emits` and no `neverSent`. A GitHub subject still has a scheme-level
    // rule: some names cannot exist whoever sends them.
    const asked = explicit?.filter(t => t.length > 0) ?? []
    const impossible = subject.startsWith("github:") ? asked.filter(impossibleGithubType) : []
    if (impossible.length === 0) return { neverSent: [] }
    const pool = (await otherEmitters(resolveProvider, providerSlug, subject)).flatMap(o => o.emits)
    const hints = impossible
      .map(t => {
        const sg = suggestionFor(t, pool)
        return sg ? `\`${t}\` -> ${sg}` : undefined
      })
      .filter((h): h is string => h !== undefined)
    return {
      neverSent: [],
      refusal: {
        error: "unknown_types",
        message:
          `no watch on ${subject} can receive ${list(impossible)}: ` +
          `${impossible.length > 1 ? "these are not GitHub event types" : "that is not a GitHub event type"} ` +
          "(names are `github.<event>.<action>` with an action GitHub documents, for example " +
          "`github.pull_request.closed`, `github.check_suite.completed`)." +
          (hints.length > 0 ? ` Did you mean: ${hints.join("; ")}.` : "") +
          " Nothing was created.",
      },
    }
  }

  const asked = explicit && explicit.length > 0 ? [...explicit] : undefined
  // What the report is about: the types the watch really carries (the default
  // set `createSentinelWatch` stored for `prUrl`, or the caller's), else the
  // provider's own defaults. Only `explicit` can cause a refusal.
  const effective = stored && stored.length > 0 ? [...stored] : (asked ?? provider.defaultTypes(subject))
  const sent = effective.filter(t => canArrive(t, emitted))
  const neverSent = effective.filter(t => !canArrive(t, emitted))
  const shownEmits = summariseEmits(emitted, provider.defaultTypes(subject))
  const verdict: WatchTypesVerdict = { emits: shownEmits, neverSent }
  if (!asked || neverSent.length === 0) return verdict

  const others = await otherEmitters(resolveProvider, providerSlug, subject)
  const pool = [...emitted, ...others.flatMap(o => o.emits)]

  const unknown = neverSent.filter(t => !canArrive(t, pool))
  if (unknown.length > 0) {
    const hints = unknown
      .map(t => {
        const s = suggestionFor(t, pool)
        return s ? `\`${t}\` -> ${s}` : undefined
      })
      .filter((h): h is string => h !== undefined)
    // A name that could exist at a hosted source is not "not an event type":
    // it is only declared by no provider known here.
    const undeclared = subject.startsWith("github:") ? unknown.filter(t => !impossibleGithubType(t)) : []
    const nonsense = unknown.filter(t => !undeclared.includes(t))
    const reasons = [
      ...(nonsense.length > 0
        ? [`${list(nonsense)}: ${nonsense.length > 1 ? "these are not event types" : "that is not an event type"}`]
        : []),
      ...(undeclared.length > 0 ? [`no provider known here declares ${list(undeclared)}`] : []),
    ]
    verdict.refusal = {
      error: "unknown_types",
      message:
        `no ${providerSlug} watch on ${subject} can receive ${list(unknown)} (${reasons.join("; ")}). ` +
        `Provider ${providerSlug} emits ${list(shownEmits)}.` +
        (hints.length > 0 ? ` Did you mean: ${hints.join("; ")}.` : "") +
        " Nothing was created.",
    }
    return verdict
  }

  if (sent.length === 0) {
    const senders = others.filter(o => neverSent.some(t => canArrive(t, o.emits))).map(o => o.slug)
    verdict.refusal = {
      error: "types_never_sent",
      message:
        `provider ${providerSlug} never sends ${list(neverSent)} for ${subject}; it emits ${list(shownEmits)}.` +
        (senders.length > 0
          ? ` Provider ${senders.join(" or ")} would send ${neverSent.length > 1 ? "them" : "it"}: pass \`provider\`.`
          : "") +
        " Nothing was created.",
    }
  }
  return verdict
}
