/**
 * `--workspace` accepts either a registered workspace slug (what the daemon's
 * `workspaceSlug` takes) or a filesystem path inside a registered workspace.
 * A path is resolved to its workspace slug locally; an unregistered path gets
 * the exact commands to fix it instead of the daemon's `no_cwd` 404.
 */

import { homedir } from "node:os"
import { isAbsolute, join, resolve } from "node:path"
import { findWorkspaceByPath, loadWorkspacesConfig } from "@agentproto/runtime/workspaces-config"

/** True when the value looks like a filesystem path rather than a short slug. */
export function looksLikeWorkspacePath(value: string): boolean {
  return (
    value === "~" ||
    value.startsWith("~/") ||
    value.startsWith("~\\") ||
    value.startsWith(".") ||
    value.includes("/") ||
    value.includes("\\") ||
    isAbsolute(value)
  )
}

export type WorkspaceFlagResult =
  | { ok: true; slug: string }
  | { ok: false; error: string }

export async function resolveWorkspaceFlag(raw: string, verb: string): Promise<WorkspaceFlagResult> {
  if (!looksLikeWorkspacePath(raw)) return { ok: true, slug: raw }
  const expanded =
    raw === "~"
      ? homedir()
      : raw.startsWith("~/") || raw.startsWith("~\\")
        ? join(homedir(), raw.slice(2))
        : raw
  const abs = resolve(expanded)
  let config
  try {
    config = await loadWorkspacesConfig()
  } catch (err) {
    return {
      ok: false,
      error:
        `agentproto ${verb}: --workspace "${raw}" looks like a path, but ~/.agentproto/workspaces.json ` +
        `could not be read (${err instanceof Error ? err.message : String(err)}). ` +
        "Pass a workspace slug from `agentproto workspace list`, or pass --cwd <dir>.",
    }
  }
  const workspace = findWorkspaceByPath(config, abs)
  if (workspace) return { ok: true, slug: workspace.slug }
  const known = config.workspaces.map((w) => w.slug).join(", ") || "(none)"
  return {
    ok: false,
    error:
      `agentproto ${verb}: --workspace "${raw}" is a path, not a registered workspace slug ` +
      `(registered: ${known}). Register the folder with \`agentproto workspace add ${raw} --slug <slug>\` ` +
      `and pass that slug, or pass \`--cwd ${raw}\`. \`agentproto workspace list\` shows the known slugs.`,
  }
}
