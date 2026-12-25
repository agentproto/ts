/** One harness CLI: what `install` runs, and the same command to show a person. */
export interface CompanionCli {
  bin: string
  /** `npm` arguments, passed to the process as they are. */
  npmArgs: readonly string[]
  /** The command to display. Never parsed. */
  install: string
}

function npmGlobal(bin: string, ...args: string[]): CompanionCli {
  return { bin, npmArgs: ["install", "-g", ...args], install: `npm i -g ${args.join(" ")}` }
}

/**
 * Harness CLIs an npx-spawned bridge drives (login, credentials), with the
 * command that installs each. `doctor` (steps/agents.ts) warns when one is
 * missing; `agentproto install <slug>` installs it. Kept in its own module so
 * `install` does not pull in every onboarding probe.
 */
export const COMPANION_CLIS: Readonly<Record<string, CompanionCli>> = {
  "claude-code": npmGlobal("claude", "--allow-scripts=@anthropic-ai/claude-code", "@anthropic-ai/claude-code"),
  codex: npmGlobal("codex", "@openai/codex"),
}
