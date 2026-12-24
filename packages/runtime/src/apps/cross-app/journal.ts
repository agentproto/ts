/**
 * One journal line per cross-app call, accepted or refused, on the same
 * stderr channel and `key=value` style as `app_call:` (`appCallLog` in
 * `apps/tools.ts`). Never carries arguments or results.
 *
 * `originRouteApp` is the app of the route the page posted to. It is declared
 * by the page, not proven by the daemon (see `decide.ts`).
 */

export interface CrossAppJournalEntry {
  readonly originRouteApp: string
  readonly targetApp: string
  readonly tool: string
  /** `ok`, `error` (the target answered with an error), or `refused:<code>`. */
  readonly result: string
}

/** Strip anything that could split a journal line. */
const field = (value: string): string => value.replace(/[\s=]+/g, "_").slice(0, 200)

export function journalCrossAppCall(entry: CrossAppJournalEntry): void {
  console.error(
    `app_cross_call: originRouteApp=${field(entry.originRouteApp)} targetApp=${field(entry.targetApp)} ` +
      `tool=${field(entry.tool)} result=${field(entry.result)}`,
  )
}
