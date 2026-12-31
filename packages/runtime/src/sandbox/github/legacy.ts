import type { SandboxExecOpts, SandboxExecResult } from "@agentproto/sandbox"

import { readSandboxLedger, upsertSandboxLedger } from "../ledger.js"
import type { GithubGrant, GithubGrantStore } from "./grants.js"

export function grantsBlockLegacyAccess(grant: Pick<GithubGrant, "phase"> | undefined): boolean {
  return grant !== undefined && grant.phase !== "revoked"
}


/** Reserve the legacy workspace before any credential can reach a reused box. */
export async function reserveLegacyGithubWorkspace(
  store: GithubGrantStore, sandboxId: string, workspace: string, ledgerPath?: string,
): Promise<boolean> {
  if (!store.lock) return false
  return store.lock(sandboxId, async () => {
    if (grantsBlockLegacyAccess(await store.read(sandboxId))) return false
    const entry = readSandboxLedger(ledgerPath).find(row => row.sandboxId === sandboxId)
    if (!entry || (entry.gitTokenWorkspace !== undefined && entry.gitTokenWorkspace !== workspace)) return false
    upsertSandboxLedger({ ...entry, gitTokenWorkspace: workspace }, ledgerPath)
    return readSandboxLedger(ledgerPath).some(row =>
      row.sandboxId === sandboxId && row.gitTokenWorkspace === workspace,
    )
  })
}

export function hasLegacyGithubEnv(env: Record<string, unknown> | undefined): boolean {
  return Object.keys(env ?? {}).some(name =>
    /^(?:GH_TOKEN|GITHUB_TOKEN|AGENTPROTO_GIT_TOKEN|GIT_CONFIG(?:_.*)?)$/i.test(name),
  )
}

const legacyProbe = [
  'if [ "${GH_TOKEN+x}${GITHUB_TOKEN+x}${AGENTPROTO_GIT_TOKEN+x}" ]; then exit 10; fi',
  'if [ -s "${GH_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/gh}/hosts.yml" ]; then exit 10; fi',
  "git config --get-regexp '^(credential([.].*)?[.]helper|http([.].*)?[.]extraheader)$' >/dev/null 2>&1",
  'case $? in 0) exit 10;; 1) exit 0;; *) exit 11;; esac',
].join("\n")

export async function inspectLegacyGithubAccess(
  exec: (input: SandboxExecOpts) => Promise<SandboxExecResult>,
  cwd?: string,
): Promise<boolean> {
  const result = await exec({
    command: legacyProbe,
    ...(cwd !== undefined ? { cwd } : {}),
    timeoutMs: 10_000,
  })
  if (result.exitCode === 0) return false
  if (result.exitCode === 10) return true
  throw new Error("The sandbox could not be checked for legacy GitHub credentials.")
}
