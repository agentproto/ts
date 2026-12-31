import type { GithubGrant, GithubGrantStore } from "./grants.js"

const intervalMs = 30_000

type Operations = {
  renew(sandboxId: string): Promise<unknown>
  revoke(sandboxId: string): Promise<unknown>
}

export async function maintainGithubGrants(
  store: Required<Pick<GithubGrantStore, "list">>, operations: Operations, now = Date.now(),
): Promise<void> {
  const due = new Map<GithubGrant, { cutoff: boolean; dueAt: number }>()
  for (const grant of await store.list()) {
    if (grant.phase === "revoked") continue
    const expired = grant.expiresAt <= now || (grant.providerSlug !== undefined && grant.installation === undefined)
    const cutoff = expired || grant.phase === "revocation-pending"
    const dueAt = cutoff
      ? (grant.phase === "active" ? Math.min(grant.expiresAt, now) : grant.retryAt ?? 0)
      : Math.max(grant.renewAt ?? 0, grant.retryAt ?? 0)
    if (dueAt <= now) due.set(grant, { cutoff, dueAt })
  }
  const tasks = [...due].sort((a, b) => Number(b[1].cutoff) - Number(a[1].cutoff) || a[1].dueAt - b[1].dueAt)
  for (const [grant, { cutoff }] of tasks.slice(0, 16)) {
    await (cutoff ? operations.revoke(grant.sandboxId) : operations.renew(grant.sandboxId))
      .catch(() => undefined)
  }
}

export function startGithubGrantMaintenance(
  store: Required<Pick<GithubGrantStore, "list">>, operations: Operations,
): { stop(): Promise<void> } {
  let inFlight: Promise<void> | undefined
  function tick() {
    if (!inFlight) {
      inFlight = maintainGithubGrants(store, operations)
        .catch(() => undefined)
        .finally(() => { inFlight = undefined })
    }
  }
  const timer = setInterval(tick, intervalMs)
  timer.unref()
  tick()
  return {
    async stop() {
      clearInterval(timer)
      await inFlight
    },
  }
}
