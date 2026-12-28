/**
 * Default timings for the gateway's background sweeps. Moved out of the
 * gateway entry to keep that file under its freeze cap.
 */

/** Default crash-detect sweep interval (crash-detect PR-1) when
 *  `crashDetectIntervalMs` is left unset — detection is default-on, so this
 *  is what actually arms the sweep for the common case of a caller never
 *  touching the knob. 30s is frequent enough to notice a crashed parked
 *  session promptly without meaningfully taxing an idle daemon. */
export const DEFAULT_CRASH_DETECT_INTERVAL_MS = 30_000

/** Default turn-liveness watchdog threshold (turn-liveness-watchdog
 *  chantier) when `turnStallAfterMs` is left unset — detection is
 *  default-on, same reasoning as `DEFAULT_CRASH_DETECT_INTERVAL_MS`. 5
 *  minutes is generous enough that a slow-starting turn or a burst of
 *  legitimate thinking time never trips it, while still catching a dead
 *  stream long before the 36-minute silence that motivated this chantier. */
export const DEFAULT_TURN_STALL_AFTER_MS = 5 * 60_000

/** Sweep interval used when `sandboxGoneRestartDefault` is on and no explicit
 *  `restartSweepIntervalMs` was configured — the opt-in is meaningless while
 *  the sweep that EXECUTES a scheduled fresh-box move is unarmed, so it arms
 *  one rather than silently doing nothing. Same cadence as the crash-detect
 *  sweep: frequent enough to move a dead-box session promptly, cheap enough
 *  to run forever. Never applies to a caller that didn't opt in. */
export const DEFAULT_SANDBOX_GONE_RESTART_SWEEP_MS = 30_000
