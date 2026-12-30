/**
 * Sentinel auto-link (AIP-60 §6, step 4) — when a session's opened PR is
 * newly recorded (`sessions.ts`'s `recordOpenedPr`, fed by
 * `command_execute`'s stamper AND both `pr-provenance-reconciler.ts` lanes —
 * all three funnel through that one registry call, so this hook fires for
 * every lane without being wired into each separately), create a sentinel
 * watching it for the owning session, unless one already exists.
 *
 * Records from the reconciler's output-scan lane (`OUTPUT_SCAN_ADAPTER`) are
 * skipped entirely: that lane only sees a PR url MENTIONED in the session's
 * output, which is no proof the session created it — a supervisor reporting
 * a child's PR must not be woken by every CI/review event on it.
 *
 * Gated by (in order): the per-spawn opt-out
 * (`SessionDescriptor.sentinelAutoWatch === false`), then
 * `config.sentinel.autoWatchPrs` (resolved fresh per call, same
 * read-per-call discipline as `messaging-defaults.ts` — a `config_set`
 * takes effect on the very next PR, no restart).
 *
 * Workflow dispatch: a session that runs `gh workflow run` (seen mid-turn in
 * its transcript) also gets a repo-scope watch limited to
 * `github.workflow_run.completed`, so a failed run outside any PR (dispatch,
 * push on the default branch) reaches it. The watch expires after a few hours.
 *
 * Idempotent: `recordOpenedPr` itself only fires this hook once per
 * genuinely NEW PR url (its own dedupe guard), and this module additionally
 * checks the store for an existing watch on the same `(subject, sessionId)`
 * under the per-pair lock `sentinel_watch` also takes
 * (`sentinel-watch-join.ts`). The lock matters because the store only sees a
 * sentinel after `provider.create` resolves: a client hook that runs
 * `agentproto sentinel watch pr <url>` right after `gh pr create` fires within
 * milliseconds of this link, and both would otherwise pass the store check
 * and leave two sentinels delivering every event twice. When an explicit
 * watch got there first, the link joins it (`mergeIntoExisting`: types
 * unioned, the more eager urgency wins) instead of adding a row.
 *
 * Strictly best-effort: a missing `gh`, an unavailable provider, or a
 * `create()` failure is logged and swallowed — auto-link must never affect
 * the PR-recording it hangs off of, nor the session's own turn.
 *
 * Superseded session note: a PR can be recorded on a row a restart/continue
 * already retired (the old row's exit-time reconcile, or a sandboxed session
 * moved to a fresh box under a new id). `resolveTargetSession` maps such an id
 * to the live end of its `continuedTo` chain, so the sentinel lands on the
 * successor — and the idempotency check runs against the successor, so the
 * successor re-recording the same PR doesn't watch it twice. Sentinels that
 * already existed when the row was retired are re-pointed by
 * `retirement-cleanup.ts`.
 *
 * Owner rule: a PR is watched by the session it was recorded on AND that
 * session's live parent (the supervisor), one sentinel each. A supervisor that
 * opened the PR for a child (REST, `pr_open` on its behalf) or a reconciler
 * that discovered it on the executor both land on the same pair, so the
 * supervisor is never left blind and a dead executor never means no watch.
 *
 * Dead session note: if the owning session later exits for good (not
 * resumable), this sentinel is NOT cancelled — same as every sentinel, its
 * provider-side watch keeps running (design §2: "the PR is still real").
 * The next event `sentinel-runtime.ts` observes for it hits the same
 * dead-session path every sentinel does: resume via `isSessionAlive`/
 * `restartSession` if possible, else park to `sentinels-parked.jsonl` and
 * mark the sentinel `orphaned` — `sentinel_list` still shows it.
 */

import { sentinelPlatform } from "./platform.js"
import { GITHUB_DEFAULT_PR_TYPES } from "./sentinel-github-normalize.js"
import { LOCAL_GH_SLUG } from "./sentinel-providers/local-gh.js"
import { providerRefusal } from "./sentinel-tools.js"
import {
  deliveryPreferenceFor,
  singleMatch,
  type SentinelProviderHandle,
  type SentinelSpec,
} from "./sentinel-providers/types.js"
import { autoSelectProviderSlug } from "./sentinel-provider-select.js"
import type { SentinelPublicUrl } from "./sentinel-public-url.js"
import { mintSentinelId, type SentinelStore } from "./sentinel-store.js"
import { findCoveringWatch, mergeIntoExisting, watchLockKey, withWatchLock } from "./sentinel-watch-join.js"
import type { MessageUrgency } from "./local-types.js"
import { OUTPUT_SCAN_ADAPTER, type RecordOpenedPrInput } from "./local-types.js"

/** The slice of `SessionDescriptor` this module reads — structural so tests
 *  don't need to construct a full descriptor. The real `SessionDescriptor`
 *  satisfies this. */
export interface AutoLinkSession {
  sentinelAutoWatch?: boolean
}

export interface SentinelAutoLinkOptions {
  store: SentinelStore
  resolveProvider: (slug: string) => Promise<SentinelProviderHandle | null>
  /** Resolves `config.sentinel.autoWatchPrs` (with the local-gh-availability
   *  default baked in) — called fresh on every opened PR, never cached. */
  autoWatchPrs: () => Promise<boolean>
  /** Resolves `config.sentinel.autoWatchUrgency` — urgency the auto-created
   *  sentinel delivers at. Called fresh per PR. Defaults to `"next-turn"`. */
  autoWatchUrgency?: () => Promise<MessageUrgency>
  activeIntervalMs?: number
  /** Public-URL source for provider auto-selection (webhook needs a stable
   *  one). Defaults to the daemon-wired resolver. */
  publicUrl?: () => SentinelPublicUrl | undefined
  log?: (line: string) => void
  /** Maps the recording session to the session the sentinel should target —
   *  the daemon wires the end of the `continuedTo` chain (see the module
   *  doc). Defaults to identity. */
  resolveTargetSession?: (sessionId: string) => string
  /** The live supervisor of a session (its recorded parent), or undefined.
   *  The daemon wires the parent when it is running. Defaults to none. */
  resolveParentSession?: (sessionId: string) => string | undefined
  /** Repo (`owner/name`) a session works in, for a dispatch that names none
   *  (`gh workflow run` without `-R`). Absent/undefined ⇒ nothing to watch. */
  resolveSessionRepo?: (sessionId: string) => Promise<string | undefined>
  /** How long a dispatch-armed run watch lives. Default 6h. */
  runWatchTtlMs?: number
  now?: () => number
}

export interface SentinelAutoLinker {
  /** Wire this as `createSessionsRegistry`'s `onOpenedPr` option. */
  onOpenedPr: (sessionId: string, input: RecordOpenedPrInput, desc: AutoLinkSession) => void
  /** Same logic as `onOpenedPr`, awaitable — for tests and any caller that
   *  wants to know when auto-link finished rather than fire-and-forget. */
  linkNow: (sessionId: string, input: RecordOpenedPrInput, desc: AutoLinkSession) => Promise<void>
  /** Wire this as `createSessionsRegistry`'s `onWorkflowDispatched` option:
   *  the dispatching session (and its live supervisor) is told when a
   *  workflow run on that repo outside a PR fails. */
  onWorkflowDispatched: (sessionId: string, dispatch: { repo?: string }, desc: AutoLinkSession) => void
  linkDispatchNow: (sessionId: string, dispatch: { repo?: string }, desc: AutoLinkSession) => Promise<void>
}

export function createSentinelAutoLinker(opts: SentinelAutoLinkOptions): SentinelAutoLinker {
  const log = opts.log ?? ((line: string): void => console.warn(line))

  const alreadyWatching = (subject: string, sessionId: string): boolean =>
    opts.store
      .list()
      .some(
        s =>
          s.spec.target.kind === "session" &&
          s.spec.target.sessionId === sessionId &&
          s.spec.match.some(m => m.subject === subject),
      )

  const link = async (recordedOn: string, input: RecordOpenedPrInput, desc: AutoLinkSession): Promise<void> => {
    if (desc.sentinelAutoWatch === false) return
    if (input.adapter === OUTPUT_SCAN_ADAPTER) return
    const sessionId = opts.resolveTargetSession?.(recordedOn) ?? recordedOn

    const enabled = await opts.autoWatchPrs()
    if (!enabled) return

    const parsed = sentinelPlatform().github.parsePrUrl(input.url)
    if (!parsed) return // not a github.com PR url — local-gh has nothing to watch

    const subject = `github:${parsed.repo}#${parsed.number}`
    const parentId = opts.resolveParentSession?.(sessionId)
    const owners = parentId && parentId !== sessionId ? [sessionId, parentId] : [sessionId]
    const urgency = (await opts.autoWatchUrgency?.()) ?? "next-turn"
    for (const owner of owners) {
      // Same lock as `sentinel_watch`: the check below and the create run
      // with no other watch for this pair in between, from either path.
      await withWatchLock(opts.store, watchLockKey(subject, owner), async () => {
        const covering = findCoveringWatch(opts.store, subject, owner, undefined)
        if (covering) {
          const joined = await mergeIntoExisting(opts, covering, {
            types: [...GITHUB_DEFAULT_PR_TYPES],
            until: { kind: "subject_terminal" },
            explicitUntil: false,
            urgency,
          })
          if (joined) return
          // Unwatched meanwhile (`sentinel_unwatch` does not take this lock):
          // nothing covers the PR any more, so fall through and create it.
          if (opts.store.get(covering.id)) {
            // Not mergeable (agentpush filters types remotely): keep the
            // session's own watch as is, never add a twin.
            log(
              `[sentinel-autolink] ${subject} for ${owner}: kept existing ${covering.id} (${covering.provider}) unchanged, auto-watch defaults not merged`,
            )
            return
          }
        }
        // An ended watch (expired, cancelled upstream) still counts: auto-link
        // never re-arms a PR the session already watched once.
        if (alreadyWatching(subject, owner)) return
        await watchOne(subject, parsed.number, owner, urgency)
      })
    }
  }

  const linkDispatch = async (
    recordedOn: string,
    dispatch: { repo?: string },
    desc: AutoLinkSession,
  ): Promise<void> => {
    if (desc.sentinelAutoWatch === false) return
    const sessionId = opts.resolveTargetSession?.(recordedOn) ?? recordedOn
    if (!(await opts.autoWatchPrs())) return
    const repo = dispatch.repo ?? (await opts.resolveSessionRepo?.(sessionId))
    if (!repo || !/^[^/#*\s]+\/[^/#*\s]+$/.test(repo)) return
    const subject = `github:${repo}`
    const now = (opts.now ?? Date.now)()
    const parentId = opts.resolveParentSession?.(sessionId)
    const owners = parentId && parentId !== sessionId ? [sessionId, parentId] : [sessionId]
    const live = (owner: string): boolean =>
      opts.store
        .list()
        .some(
          s =>
            s.status === "active" &&
            s.spec.target.kind === "session" &&
            s.spec.target.sessionId === owner &&
            s.spec.match.some(m => m.subject === subject),
        )
    if (owners.every(live)) return
    const urgency = (await opts.autoWatchUrgency?.()) ?? "next-turn"
    // Workflow runs outside a PR are only seen by the local-gh repo poll.
    const provider = await opts.resolveProvider(LOCAL_GH_SLUG)
    if (!provider) {
      log(`[sentinel-autolink] provider "${LOCAL_GH_SLUG}" unavailable — not watching runs of ${repo}`)
      return
    }
    for (const owner of owners) {
      // Same lock as `sentinel_watch`, so an explicit watch on this repo
      // arriving mid-create joins this sentinel instead of adding a twin.
      await withWatchLock(opts.store, watchLockKey(subject, owner), async () => {
        if (live(owner)) return
        const spec: SentinelSpec = {
          match: singleMatch(subject, ["github.workflow_run.completed"]),
          until: { kind: "at", ms: now + (opts.runWatchTtlMs ?? 6 * 60 * 60_000) },
          target: { kind: "session", sessionId: owner, urgency },
          provider: LOCAL_GH_SLUG,
          label: `auto:runs:${repo}`,
          group: owner,
        }
        const id = mintSentinelId()
        try {
          const handle = await provider.create(spec, deliveryPreferenceFor(provider, opts.activeIntervalMs ?? 15_000), {
            sentinelId: id,
          })
          const awaitingLogin = (await providerRefusal(provider, LOCAL_GH_SLUG))?.message
          opts.store.create({ id, spec, provider: LOCAL_GH_SLUG, handle, ...(awaitingLogin ? { awaitingLogin } : {}) })
        } catch (err) {
          log(`[sentinel-autolink] failed to watch runs of ${repo}: ${err instanceof Error ? err.message : String(err)}`)
        }
      })
    }
  }

  const watchOne = async (subject: string, prNumber: number, owner: string, urgency: MessageUrgency): Promise<void> => {
    // Same order as `sentinel_watch` (agentpush > webhook > local-gh). A
    // best-effort auto-link never leaves a PR unwatched just because the
    // preferred backend is down: on any failure it retries once on local-gh.
    const selected = await autoSelectProviderSlug({
      resolveProvider: opts.resolveProvider,
      ...(opts.publicUrl ? { publicUrl: opts.publicUrl } : {}),
    })
    const candidates = selected === LOCAL_GH_SLUG ? [LOCAL_GH_SLUG] : [selected, LOCAL_GH_SLUG]

    for (const slug of candidates) {
      const provider = await opts.resolveProvider(slug)
      if (!provider) {
        log(`[sentinel-autolink] provider "${slug}" unavailable — not watching ${subject} via it`)
        continue
      }
      const spec: SentinelSpec = {
        match: singleMatch(subject, [...GITHUB_DEFAULT_PR_TYPES]),
        until: { kind: "subject_terminal" },
        target: { kind: "session", sessionId: owner, urgency },
        provider: slug,
        label: `auto:pr#${prNumber}`,
        group: owner,
      }
      const id = mintSentinelId()
      try {
        const handle = await provider.create(
          spec,
          deliveryPreferenceFor(provider, opts.activeIntervalMs ?? 15_000),
          { sentinelId: id },
        )
        // Kept even when the provider is logged out, but not listed `active`.
        const awaitingLogin = (await providerRefusal(provider, slug))?.message
        opts.store.create({ id, spec, provider: slug, handle, ...(awaitingLogin ? { awaitingLogin } : {}) })
        break
      } catch (err) {
        log(`[sentinel-autolink] failed to auto-watch ${subject} via ${slug}: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
  }

  return {
    onOpenedPr(sessionId, input, desc) {
      void link(sessionId, input, desc).catch(err =>
        log(`[sentinel-autolink] unhandled error for ${sessionId}: ${err instanceof Error ? err.message : String(err)}`),
      )
    },
    linkNow: link,
    onWorkflowDispatched(sessionId, dispatch, desc) {
      void linkDispatch(sessionId, dispatch, desc).catch(err =>
        log(`[sentinel-autolink] unhandled dispatch error for ${sessionId}: ${err instanceof Error ? err.message : String(err)}`),
      )
    },
    linkDispatchNow: linkDispatch,
  }
}
