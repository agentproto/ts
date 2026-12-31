/**
 * What an approval card says about an install plan applied from its token: the apps it will install, their versions and where they come from. The
 * source is named by its host and its owner/repo (or file name) only; the raw string of a source is never shown.
 */

type PlanStepLike = { appId: string; version?: string; source: unknown; ownerOpens?: readonly string[] }
export type PlanSummary = { root: string; steps: PlanStepLike[] }

const lastSegments = (path: string, count: number): string => path.split("/").filter(Boolean).slice(-count).join("/")

/** `host owner/repo`, `host file.agentapp`, a directory's own name; anything else is not named. */
export function sourceLabel(source: unknown): string {
  if (source === null || typeof source !== "object") return "unnamed source"
  const { kind, url, dir } = source as { kind?: unknown; url?: unknown; dir?: unknown }
  if (kind === "local") return "local directory"
  if (kind === "dir") return typeof dir === "string" && dir !== "" ? `local directory ${lastSegments(dir, 1)}` : "local directory"
  if (typeof url !== "string") return "unnamed source"
  const place = (host: string, path: string): string => {
    const clean = path.split(/[?#]/)[0] ?? ""
    return `${host} ${kind === "agentapp" ? lastSegments(clean, 1) : lastSegments(clean, 2).replace(/\.git$/, "")}`.trim()
  }
  try {
    const parsed = new URL(url)
    if (parsed.hostname !== "") return place(parsed.hostname, parsed.pathname)
  } catch {
    // An scp-like address (`user@host:owner/repo`) is read below.
  }
  const scp = /^[^@\s/]+@([^:\s/]+):(\S+)$/.exec(url)
  return scp ? place(scp[1]!, scp[2]!) : "unnamed source"
}

/** The pinned revision or digest of a downloaded source, shortened. */
function revisionOf(source: unknown): string | undefined {
  const { sha, sha256 } = (source ?? {}) as { sha?: unknown; sha256?: unknown }
  const pin = typeof sha === "string" ? sha : sha256
  return typeof pin === "string" && /^[0-9a-f]{12,}$/i.test(pin) ? pin.slice(0, 12) : undefined
}

/** What a step opens to its owner from a messaging client. Only a folder is read before the install; a download says that it is not known yet. */
function remoteOpening(step: PlanStepLike): { asksRemoteOpening?: string[] | string } {
  if (step.ownerOpens !== undefined && step.ownerOpens.length > 0) return { asksRemoteOpening: [...step.ownerOpens] }
  const kind = (step.source as { kind?: unknown } | null | undefined)?.kind
  return kind === "dir" || kind === "local" ? {} : { asksRemoteOpening: "not known before the download" }
}

/** The one presentation of a plan, for the card, its preview and the payload bound to the call. */
export function planPresentation(plan: PlanSummary, args: Record<string, unknown>): Record<string, unknown> {
  return {
    root: plan.root,
    steps: plan.steps.map(step => ({
      appId: step.appId,
      ...(step.version !== undefined ? { version: step.version } : {}),
      source: sourceLabel(step.source),
      ...(revisionOf(step.source) !== undefined ? { revision: revisionOf(step.source) } : {}),
      ...remoteOpening(step),
    })),
    runsBuild: args.allowBuild === true,
  }
}
