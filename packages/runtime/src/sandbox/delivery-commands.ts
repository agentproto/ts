/**
 * Pure command builders and constants for sandbox delivery/checkpoints.
 * Split out of `delivery.ts`, which re-exports them to keep its surface.
 */

import { CHECKPOINT_BRANCH_PREFIX, shellQuote } from "./workspace-remote.js"
import { commitMessageWithSessionTrailer } from "../git/provenance.js"

export const DELIVERY_BUNDLE_FILE = "delivery.bundle"
export const DELIVERY_RECORD_FILE = "delivery.json"
export const DELIVERY_PATCH_FILE = "delivery.patch"
export const CHECKPOINT_BUNDLE_FILE = "checkpoint.bundle"
export const CHECKPOINT_RECORD_FILE = "checkpoint.json"
export const CHECKPOINT_PATCH_FILE = "checkpoint.patch"
/** Box-local ref the latest snapshot commit is parked at (outside `refs/heads`,
 *  so it never shows up as a branch of the agent's own). */
export const SNAPSHOT_REF = "refs/agentproto/checkpoint"
/** Bundles above this are left in the box and reported, not downloaded. */
export const DEFAULT_BUNDLE_MAX_BYTES = 50 * 1024 * 1024

export const BOX_BUNDLE_PATH = "/tmp/agentproto-delivery.bundle"
export const BOX_CHECKPOINT_BUNDLE_PATH = "/tmp/agentproto-checkpoint.bundle"
export const BOX_PATCH_PATH = "/tmp/agentproto-delivery.patch"
export const BOX_CHECKPOINT_PATCH_PATH = "/tmp/agentproto-checkpoint.patch"

/** The remote branch carrying `branch`'s uncommitted-work snapshot.
 *  `refPrefix` defaults to {@link CHECKPOINT_BRANCH_PREFIX} — the value
 *  every checkpoint used before it became configurable
 *  ({@link SandboxCheckpointConfig.refPrefix}); passing a custom prefix only
 *  changes where a FUTURE checkpoint lands, so the caller is responsible for
 *  also using it when reading a checkpoint back (`sandbox-workspace-remote.
 *  ts`'s `planSandboxWorkspace` takes the same `refPrefix` for that reason). */
export function checkpointBranchOf(branch: string, refPrefix: string = CHECKPOINT_BRANCH_PREFIX): string {
  return `${refPrefix}${branch}`
}

export interface SandboxDeliveryTarget {
  checkoutDir: string
  /** `wt/<slug>` */
  branch: string
  /** Commit the branch was cut from. */
  baseSha: string
}

/** DISK-FULL / WEDGED-SESSION RESCUE — remote branch namespace the rescue
 *  push carries everything to: `rescue/<session>` (or
 *  `rescue/<sandboxId>-<session>` when a caller disambiguates). Distinct
 *  from the checkpoint namespace: a rescue is a LAST-resort copy of the
 *  whole checkout state, never the branch a restart would fast-forward. */
export const RESCUE_BRANCH_PREFIX = "rescue/"

/**
 * The host-side rescue push for a wedged session (`run$ not needed): one
 * exec into the box that stages EVERYTHING, commits it with hooks disabled
 * (a full-disk box cannot run hook scripts; the commit may be empty — the
 * push then carries the branch's commits alone) and force-pushes it to the
 * rescue branch. Every step tolerates failure except the final push, whose
 * exit code is the result — a rescue that cannot push reports `failed`
 * and the caller still reports the delivery record's own outcome.
 */
export function buildRescuePushCommand(target: SandboxDeliveryTarget, rescueBranch: string): string {
  const message = shellQuote(`agentproto rescue: state of ${target.branch} before the box went away`)
  return (
    `cd ${shellQuote(target.checkoutDir)} && ` +
    `git add -A && ` +
    `{ git commit --no-verify -m ${message} || ` +
    `echo ${RESCUE_NOTHING_TO_COMMIT_MARKER}: $?; } && ` +
    `git push --no-verify origin ${shellQuote(`HEAD:refs/heads/${rescueBranch}`)}`
  )
}

/** Marker {@link buildRescuePushCommand} prints when `git commit` found
 *  nothing to commit — expected during a rescue, never a failure. */
export const RESCUE_NOTHING_TO_COMMIT_MARKER = "rescue-nothing-to-commit"

/**
 * Probe the branch and snapshot uncommitted work in one round trip. The
 * snapshot goes through a COPY of the index (`GIT_INDEX_FILE`), so `git add
 * -A` stages nothing in the agent's own index; `.gitignore`d paths
 * (node_modules, dist) stay out. The copy is made with `cp -p`: keeping the
 * index mtime lets git's racy-entry protection work as it does on the real
 * index. A plain `cp` stamps the copy with a fresh mtime, which makes an
 * entry written in the same second look stat-clean, so a same-size edit
 * would be skipped and the snapshot would carry the OLD content. A failing
 * snapshot never fails the probe: commits can still be delivered without it.
 */
export function buildProbeCommand(
  target: SandboxDeliveryTarget,
  opts?: {
    /** `false` reverts to the pre-checkpoint behaviour: only COUNT
     *  uncommitted files, never snapshot/commit them. Default true. Driven
     *  by {@link ResolvedSandboxCheckpointConfig.onTeardown} for the
     *  teardown delivery call — `"teardown"` absent from `on` means
     *  "deliver the branch, but don't bother rescuing uncommitted work". */
    snapshotUncommitted?: boolean
    /** Recorded in the snapshot commit message when taking a checkpoint
     *  mid-session (`sandbox-agent-session-proxy.ts`'s `turnsSent`) — purely
     *  a human-readable breadcrumb, not parsed back. */
    turn?: number
    /** Stamped as an `Agentproto-Session:` trailer on the snapshot commit —
     *  the branch's authoring session, for PR authorship attribution. */
    sessionId?: string
  },
): string {
  const snapshotUncommitted = opts?.snapshotUncommitted ?? true
  const range = shellQuote(`${target.baseSha}..refs/heads/${target.branch}`)
  // Emit one `uncommitted-file=<path>` line per path after the count so a
  // migration refusal can name the files the checkpoint did not deliver.
  const uncommittedPaths =
    `git status --porcelain | sed 's/^...//' | sed 's/^/uncommitted-file=/'`
  if (!snapshotUncommitted) {
    return (
      `cd ${shellQuote(target.checkoutDir)} && ` +
      `echo "ahead=$(git rev-list --count ${range})" && ` +
      `n=$(git status --porcelain | wc -l | tr -d ' ') && echo "uncommitted=$n" && ` +
      `${uncommittedPaths} && ` +
      `echo "head=$(git rev-parse HEAD)"`
    )
  }
  const snapshot = buildSnapshotCommand(target, opts)
  return (
    `cd ${shellQuote(target.checkoutDir)} && ` +
    `echo "ahead=$(git rev-list --count ${range})" && ` +
    `n=$(git status --porcelain | wc -l | tr -d ' ') && echo "uncommitted=$n" && ` +
    `${uncommittedPaths} && ` +
    `echo "head=$(git rev-parse HEAD)" && ` +
    `if [ "$n" -gt 0 ]; then { ${snapshot}; } || echo "snapshot=failed"; rm -f "$idx"; fi`
  )
}

/**
 * Snapshot uncommitted work as a commit object (parent: HEAD) parked at
 * {@link SNAPSHOT_REF}, without touching the agent's own index, worktree or
 * branch. `git add -A` runs against a COPY of the index (`GIT_INDEX_FILE`),
 * so `.gitignore`d paths (node_modules, dist) stay out. The copy is made with
 * `cp -p`: keeping the index mtime lets git's racy-entry protection work as
 * it does on the real index. A plain `cp` stamps the copy with a fresh mtime,
 * which makes an entry written in the same second look stat-clean, so a
 * same-size edit would be skipped and the snapshot would carry the OLD
 * content.
 */
export function buildSnapshotCommand(
  target: SandboxDeliveryTarget,
  opts?: {
    /** Recorded in the snapshot commit message; a human-readable breadcrumb. */
    turn?: number
    /** Stamped as an `Agentproto-Session:` trailer on the snapshot commit. */
    sessionId?: string
  },
): string {
  const turnSuffix = opts?.turn !== undefined ? ` turn ${opts.turn}` : ""
  const baseMessage = `agentproto checkpoint: uncommitted work on ${target.branch}${turnSuffix}`
  const message = shellQuote(
    opts?.sessionId
      ? commitMessageWithSessionTrailer(baseMessage, opts.sessionId)
      : baseMessage,
  )
  return (
    `idx=$(mktemp -u) && { cp -p "$(git rev-parse --git-path index)" "$idx" 2>/dev/null || true; } && ` +
    `GIT_INDEX_FILE="$idx" git add -A && tree=$(GIT_INDEX_FILE="$idx" git write-tree) && ` +
    `snap=$(git commit-tree "$tree" -p HEAD -m ${message}) && ` +
    `git update-ref ${SNAPSHOT_REF} "$snap" && echo "snapshot=$snap" && echo "tree=$tree"`
  )
}

/** Every push from the box skips client-side hooks: a checkpoint or teardown
 *  delivery is a safety-net backup, and a repo's `pre-push` gate (e.g. one
 *  that requires a changeset) must not stop it from landing. */
const PUSH = "push --no-verify"

export function buildPushCommand(target: SandboxDeliveryTarget): string {
  return `git -C ${shellQuote(target.checkoutDir)} ${PUSH} -u origin ${shellQuote(target.branch)}`
}

/** Force-push the snapshot: each checkpoint replaces the previous one.
 *  `refPrefix` — see {@link checkpointBranchOf}. */
export function buildCheckpointPushCommand(
  target: SandboxDeliveryTarget,
  refPrefix?: string,
  policy: CheckpointPushPolicy = "private-only",
): string {
  const refspec = shellQuote(`+${SNAPSHOT_REF}:refs/heads/${checkpointBranchOf(target.branch, refPrefix)}`)
  const push = `git -C ${shellQuote(target.checkoutDir)} ${PUSH} origin ${refspec}`
  if (policy === "always") return push
  // Visibility is read from the host's public API with NO credentials: an
  // anonymous 200 means public, an anonymous 404 means the repository is not
  // world-readable. Anything else (another host, no network, a rate limit,
  // no origin) is "unknown" and withholds the push.
  return (
    `url=$(git -C ${shellQuote(target.checkoutDir)} remote get-url origin 2>/dev/null) || url=""; ` +
    `slug=$(printf '%s' "$url" | sed -E -n 's#^(https?://([^/@]*@)?|ssh://[^/@]*@|[A-Za-z0-9._-]+@)github\\.com[:/]+([^/]+/[^/]+)$#\\3#p' | sed -E 's#(\\.git)?/*$##'); ` +
    `vis=unknown; if [ -n "$slug" ]; then ` +
    `code=$(curl -s -o /dev/null -m 10 -w '%{http_code}' "https://api.github.com/repos/$slug" 2>/dev/null); ` +
    `case "$code" in 200) vis=public;; 404) vis=private;; esac; fi; ` +
    `if [ "$vis" = private ]; then ${push}; else echo "${CHECKPOINT_PUSH_WITHHELD_MARKER}: repository visibility is $vis"; fi`
  )
}

/** Whether a checkpoint snapshot may be force-pushed to the origin remote.
 *  `"private-only"` (default): only when the host's API says the repository
 *  is not public; unknown visibility withholds the push. `"always"`: an
 *  explicit opt-in, no visibility check. `"never"`: the snapshot stays in the
 *  box / is bundled to the host. */
export type CheckpointPushPolicy = "private-only" | "always" | "never"

/** Printed by the gated checkpoint push when it did not push (exit 0). */
export const CHECKPOINT_PUSH_WITHHELD_MARKER = "checkpoint-push-withheld"

/** Marker {@link buildCheckpointDeleteCommand} prints when the remote no
 *  longer has the checkpoint ref — the delete then still exits 0, but the
 *  runner can tell "was absent" apart from "was deleted". */
export const CHECKPOINT_REF_ABSENT_MARKER = "checkpoint-ref-absent"

/** Delete the checkpoint branch once the work it rescued is safe elsewhere.
 *  A missing remote ref is success, not failure: the exit code is 0 both when
 *  the push deleted it and when `ls-remote` confirms it is already gone;
 *  only a ref that still exists (or cannot be checked) fails. `refPrefix` —
 *  see {@link checkpointBranchOf}. */
export function buildCheckpointDeleteCommand(target: SandboxDeliveryTarget, refPrefix?: string): string {
  const ref = checkpointBranchOf(target.branch, refPrefix)
  return (
    `git -C ${shellQuote(target.checkoutDir)} ${PUSH} origin --delete ${shellQuote(ref)} 2>&1 || ` +
    `{ git ls-remote --exit-code origin ${shellQuote(`refs/heads/${ref}`)} >/dev/null; ` +
    `test $? -eq 2 && echo ${CHECKPOINT_REF_ABSENT_MARKER}; }`
  )
}

/** Creates the bundle and prints its size in bytes. `tip` defaults to the
 *  branch; a snapshot delivery bundles up to {@link SNAPSHOT_REF} instead. */
export function buildBundleCommand(
  target: SandboxDeliveryTarget,
  tip: string = target.branch,
  boxPath: string = BOX_BUNDLE_PATH,
): string {
  const range = shellQuote(`${target.baseSha}..${tip}`)
  return (
    `git -C ${shellQuote(target.checkoutDir)} bundle create --quiet ${boxPath} ${range} && ` +
    `wc -c < ${boxPath}`
  )
}

/** Writes the uncommitted-work snapshot as a patch file inside the box and
 *  prints its size in bytes. The patch is `git diff --binary` from the
 *  snapshot's parent to the snapshot commit, so it applies to the work
 *  branch checkout with `git apply`. */
export function buildUncommittedPatchCommand(
  target: SandboxDeliveryTarget,
  boxPath: string = BOX_CHECKPOINT_PATCH_PATH,
  tip: string = SNAPSHOT_REF,
): string {
  return (
    `git -C ${shellQuote(target.checkoutDir)} diff --binary ${shellQuote(`${tip}^`)} ${shellQuote(tip)} ` +
    `> ${shellQuote(boxPath)} && wc -c < ${shellQuote(boxPath)}`
  )
}

/** Printed by the provenance stamp when it added no commit because the
 *  branch is already published. */
export const PROVENANCE_STAMP_SKIPPED_MARKER = "provenance-stamp-skipped"

/** The empty provenance commit's subject (see {@link buildProvenanceStampCommand}). */
export const PROVENANCE_COMMIT_SUBJECT = "agentproto: delivered work"

/**
 * Stamp the authoring session onto the DELIVERED work branch itself: append
 * an empty commit (same tree as the tip, parent: the tip) whose message
 * carries the `Agentproto-Session:` trailer. The checkpoint ref is deleted
 * once the checkout is clean and the branch is pushed, so it can't be the
 * only carrier of the trailer - a PR opened after a clean teardown reads the
 * trailer off the branch's own commits (`pr-provenance-stamp.ts`).
 *
 * Built with plumbing (`commit-tree` + `update-ref` with the old value
 * guarded) so the agent's index and worktree are never touched, and a no-op
 * when the tip already carries this session's trailer. Run for the teardown
 * delivery only - the agent is already killed, so nothing races the ref.
 */
export function buildProvenanceStampCommand(target: SandboxDeliveryTarget, sessionId: string): string {
  const ref = shellQuote(`refs/heads/${target.branch}`)
  const trailer = shellQuote(`Agentproto-Session: ${sessionId}`)
  const message = shellQuote(commitMessageWithSessionTrailer(PROVENANCE_COMMIT_SUBJECT, sessionId))
  const remoteRef = shellQuote(`refs/heads/${target.branch}`)
  return (
    `cd ${shellQuote(target.checkoutDir)} && ref=${ref} && ` +
    // A branch the remote already has (a PR branch, an earlier delivery) gets
    // no extra commit: it would only re-trigger CI. When the remote cannot be
    // asked, the command fails (and is retried) instead of guessing; a
    // checkout with no origin is stamped.
    `{ if git remote get-url origin >/dev/null 2>&1; then ` +
    `git ls-remote --exit-code --heads origin ${remoteRef} >/dev/null 2>&1; rc=$?; ` +
    `else rc=2; fi; ` +
    `if [ "$rc" -eq 0 ]; then echo ${PROVENANCE_STAMP_SKIPPED_MARKER}; ` +
    `elif [ "$rc" -ne 2 ]; then echo "could not ask the remote whether the branch is published (git exit $rc)" >&2; exit 1; else ` +
    `{ git log -1 --format=%B "$ref" | grep -qxF ${trailer} || ` +
    `{ old=$(git rev-parse "$ref") && new=$(git commit-tree "$ref^{tree}" -p "$old" -m ${message}) && ` +
    `git update-ref "$ref" "$new" "$old"; }; }; fi; }`
  )
}
