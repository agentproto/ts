/**
 * Target ids of exposed app tools (design 2.2, 7 item 1).
 *
 * An installed app's `exposes.tools` are registered as `<prefix>_<name>`
 * (`apps/exposed-tools.ts`), so the wrapper sees the native-looking name
 * `agentproto/<prefix>_<name>`. The registration records the real target
 * (`app:<appId>/<toolId>`, the form `tools.modes` uses) here, so the built-in
 * `app:*` default and `tools.detach` keys match it. The floor keeps matching
 * the native name. Names are unique per app prefix; a later request that
 * registers the same name overwrites the entry with the same value.
 */

// Keyed by registered tool name (`<prefix>_<name>`): bounded by the exposed tools of the installed
// apps, so no eviction is needed.
const targets = new Map<string, string>()

export function rememberExposedTarget(name: string, target: string): void {
  targets.set(name, target)
}

export function exposedTargetOf(name: string): string | undefined {
  return targets.get(name)
}
