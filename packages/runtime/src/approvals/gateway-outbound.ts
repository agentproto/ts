/**
 * What a gateway may send outside itself.
 *
 * A gateway that keeps nothing (`persist: false`) is meant for build scripts
 * and test processes. It points its stores at throwaway directories
 * (`lifecycle/gateway-tmp-dirs.ts`), so nothing it writes survives it: its
 * approvals die with it, its follow-up ledger dies with it. Anything it sends
 * to a person — a card in a chat, a reminder, a reach transmission — outlives
 * the process and cannot be taken back: a card would be answerable from that
 * chat while the request it belongs to is gone, and no later daemon holds it either.
 *
 * So the rule is one line, and it is written here, once, instead of each
 * sender deciding for itself: only a gateway whose state outlives it sends
 * anything outside.
 */

/**
 * May this gateway send anything outside itself (cards, reminders,
 * transmissions)?
 *
 * `approvalsHomeDir` is set only when the gateway keeps nothing: it names the
 * throwaway directory that gateway's approvals live in. Absent, the state is on
 * disk under the daemon home, and what it sends belongs to a process that can
 * still answer and retire it.
 */
export function maySendOutside(approvalsHomeDir: string | undefined): boolean {
  return approvalsHomeDir === undefined
}
