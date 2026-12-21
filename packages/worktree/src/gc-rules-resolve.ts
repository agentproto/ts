/**
 * Resolve the effective gc rules of one repo: defaults → host `gc-rules.json`
 * → the repo's `worktree.gc` (committed base ref). Fail-closed: an ABSENT layer
 * (no file / no `agentproto.json` / unknown base ref) is skipped, an INVALID
 * one throws — a typo in a protective layer must never fall back to weaker rules.
 */
import { loadConfigFromBase } from "./config.js"
import { loadGlobalGcRules, resolveGcRules, type ResolvedGcRules } from "./gc-rules.js"

export async function resolveRepoGcRules(
  repoRoot: string,
  baseRef: string,
  options: { home?: string } = {},
): Promise<ResolvedGcRules> {
  const [globalRules, config] = await Promise.all([
    loadGlobalGcRules(options.home),
    loadConfigFromBase(repoRoot, baseRef),
  ])
  return resolveGcRules([globalRules, config?.worktree?.gc])
}
