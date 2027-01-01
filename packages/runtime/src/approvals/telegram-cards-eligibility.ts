/**
 * Who may post a Telegram card.
 *
 * A card outlives the process that posts it: it sits in a chat until something
 * edits it, and the only thing that ever edits it is the bridge of the process
 * whose approvals store holds that request. A gateway that keeps nothing
 * (`persist: false`) points its approvals at a throwaway directory
 * (`lifecycle/gateway-tmp-dirs.ts`), so when it goes away its records go with
 * it: no expiry event is ever emitted for them, no later daemon reads that
 * home, and a card it posted can be neither answered nor closed. Its "open the
 * request" link cannot resolve either, since the daemon serving the page is not
 * the one holding the record.
 *
 * So the rule is one line, and it is stated here rather than inline so it can
 * be tested without booting a gateway: only a process whose approvals outlive
 * it posts cards.
 */

/**
 * May this gateway post Telegram cards (approvals and parked permissions)?
 *
 * `approvalsHomeDir` is set only when the gateway keeps nothing: it names the
 * throwaway directory the approvals of that gateway live in. Absent, the
 * approvals are on disk under the daemon home and the cards belong to a process
 * that can close them.
 */
export function mayPostTelegramCards(approvalsHomeDir: string | undefined): boolean {
  return approvalsHomeDir === undefined
}
