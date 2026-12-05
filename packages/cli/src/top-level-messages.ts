/**
 * Top-level `agentproto` messages a first-time user meets: the "where to
 * start" block at the head of the usage, and the error for an argument that
 * is not a verb. Kept out of `cli.ts` (which runs `main` on import) so they
 * can be tested.
 */

/** Shown right under the usage title: the two commands to start with. */
export const NEW_HERE_BLOCK = `New here? Start with:
  agentproto setup     guided first run: checks this machine and sets up what is missing
  agentproto doctor    read-only check: what works, what is missing, and the fix for each
`

/**
 * `agentproto <not-a-verb>`: the error alone, plus where to find the verbs.
 * The full usage (200+ lines) used to follow it and scrolled the error
 * itself off the screen.
 */
export function unrecognisedArgumentsMessage(argv: readonly string[]): string {
  return (
    `agentproto: unrecognised argument(s): ${argv.join(" ")}\n` +
    "  Run `agentproto --help` for the list of commands.\n"
  )
}
