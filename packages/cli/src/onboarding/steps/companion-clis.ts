/**
 * Harness CLIs an npx-spawned bridge drives (login, credentials), with the
 * command that installs each. `doctor` (steps/agents.ts) warns when one is
 * missing; `agentproto install <slug>` warns right after the install, with
 * the same fix command. Kept in its own module so `install` does not pull in
 * every onboarding probe.
 */
export const COMPANION_CLIS: Readonly<Record<string, { bin: string; install: string }>> = {
  "claude-code": { bin: "claude", install: "npm i -g --allow-scripts=@anthropic-ai/claude-code @anthropic-ai/claude-code" },
  codex: { bin: "codex", install: "npm i -g @openai/codex" },
}
