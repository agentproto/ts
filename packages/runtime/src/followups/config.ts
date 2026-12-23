/**
 * Follow-up policy types (top-level `followups` of the daemon config), kept
 * beside the follow-up code; `config.ts` re-exports them.
 */

/**
 * How the daemon starts a fresh session of an agent (by its operator label)
 * when something comes due or a wait is answered and none is alive.
 */
export type FollowupsLauncherConfig =
  | { type: "mcp_imported_call"; alias: string; toolName: string; args?: Record<string, unknown> }
  | { type: "command"; command: string; args?: string[]; timeoutMs?: number }

/**
 * Follow-up ledger policy (top-level `followups`).
 *
 * `represent`: present an unanswered approval to the human again, in active
 * hours only. Absent: no reminder is ever sent. Present: every field below is
 * optional and falls back to a generic example default, listed here as such
 * (no published evidence establishes an optimal cadence; tune it).
 *
 *   steps        delays after the previous presentation, one per reminder
 *                (ISO 8601). Default ["PT4H", "P1D", "P3D"].
 *   maxPerDay    reminders per human per local day; the first presentation
 *                is never counted nor held back. Default 3.
 *   quietHours   { start, end, timezone }: nothing is sent inside it, a
 *                reminder due then goes out when it ends. Default
 *                22:00 to 08:00 UTC.
 *   snoozes      [{ id, in, label }]: the "later" buttons. Default tomorrow,
 *                in 3 days, in a week.
 *   maxSnoozes   per wait, after which it joins the review. Default 3.
 *   dropLabel    the button that closes the wait and cancels the approval.
 *   reengageAfter  delay (ISO 8601, e.g. "P2D") after which a wait nobody
 *                answered is no longer presented: its owning agent is told
 *                once instead, in active hours and within maxPerDay, so it can
 *                find out what is in the way. Off when absent. A wait with no
 *                owner keeps the steps. With `steps: []` nothing is ever
 *                presented twice.
 *   reengageNote what the notice asks that agent to do, instead of the default
 *                instructions (at most 1000 characters). Two rules are always
 *                added and cannot be changed: silence is not an agreement; one
 *                message per subject, no second attempt.
 *   reengageByAgent  { "<agent label>": { after?, note? } }: the same two
 *                settings for one owning agent. `after` is a duration, or false
 *                to turn it off for that agent, whose waits then follow the
 *                steps. It also works with no general `reengageAfter`. What is
 *                absent or invalid follows the general value. It also sets how
 *                far apart two notices to that agent are.
 *
 *   e.g. { "steps": [], "reengageAfter": "P2D",
 *          "reengageByAgent": {
 *            "sales": { "after": "P1D", "note": "Offer a smaller first step." },
 *            "accounting": { "after": "P4D" },
 *            "release-bot": { "after": false } } }
 *
 * When the steps are used up the wait is listed in the review and stays open;
 * if its owner is still to be told (`reengageAfter`), it is listed once that is
 * done. The host never closes a wait on its own. Read at boot. An invalid
 * value is reported in the log and falls back; it never stops the daemon.
 */
export interface FollowupsConfig {
  /** Starts a fresh session of an agent when none carrying its operator label
   *  is alive. Absent: such a notice stays queued and is shown `undelivered`. */
  launcher?: FollowupsLauncherConfig
  /** A yes opens a commitment "act on it" for the owning agent, due after
   *  this many ms. 0 turns it off. Default 86400000 (24 h). */
  actOnYesMs?: number
  /** The test channel (`followups/test-channel.ts`): an agent opens a TEST
   *  card delivered to its own session and answers it itself (yes, later,
   *  drop it) to prove the follow-up mechanics without a human. Off by
   *  default; never reaches a phone or any REACH route. `actOnYesMs`: the
   *  act-on-yes delay of a test card (default 120000). `cardTtlMs`: how long a
   *  test card stays pending (default 3600000). */
  testChannel?: { enabled?: boolean; actOnYesMs?: number; cardTtlMs?: number }
  represent?: {
    steps?: string[]
    maxPerDay?: number
    quietHours?: { start: string; end: string; timezone: string } | null
    snoozes?: Array<{ id: string; in: string; label: string }>
    maxSnoozes?: number
    dropLabel?: string
    reengageAfter?: string
    reengageNote?: string
    reengageByAgent?: Record<string, { after?: string | false; note?: string }>
  }
}
