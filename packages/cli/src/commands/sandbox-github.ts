import { parseArgs } from "node:util"
import type { createHostGithubGrants } from "@agentproto/runtime"

type GithubGrantOps = Pick<ReturnType<typeof createHostGithubGrants>, "grantGithub" | "revokeGithub">
type Verb = "grant-github" | "revoke-github"

export const sandboxGithubUsage = `agentproto sandbox grant-github <sandbox-id> --profile <ref> --repo <owner/repo> --repo-id <id> [--json]
agentproto sandbox revoke-github <sandbox-id> [--json]`


const messages: Record<string, string> = {
  github_grant_exists: "This sandbox already has a GitHub grant. Revoke it before granting another repository.",
  github_legacy_access_present: "The sandbox already has legacy GitHub credentials.",
  github_legacy_check_failed: "The sandbox could not be checked for legacy GitHub credentials.",
  github_profile_not_found: "The GitHub App profile was not found.",
  github_profile_disabled: "The GitHub App profile is disabled.",
  github_repo_not_allowed: "The requested repository is not allowed.",
  github_token_scope_unverified: "GitHub token scope or expiry could not be verified.",
  sandbox_egress_credential_unsupported: "This sandbox provider does not support egress credentials.",
}

export async function runSandboxGithub(
  verb: Verb, argv: readonly string[], operations: GithubGrantOps,
): Promise<number> {
  const json = argv.includes("--json")
  function fail(code: string, message: string, status: number) {
    if (json) console.log(JSON.stringify({ ok: false, code, message }))
    else console.error(message)
    return status
  }
  try {
    const { values, positionals } = parseArgs({
      args: [...argv], allowPositionals: true, options: {
        json: { type: "boolean" },
        ...(verb === "grant-github" ? {
          profile: { type: "string" } as const, repo: { type: "string" } as const,
          "repo-id": { type: "string" } as const,
        } : {}),
      },
    })
    const [sandboxId] = positionals
    if (!sandboxId || positionals.length !== 1) {
      return fail("github_grant_invalid", sandboxGithubUsage, 2)
    }
    const repoId = Number(values["repo-id"])
    let result: Awaited<ReturnType<GithubGrantOps["grantGithub"] | GithubGrantOps["revokeGithub"]>>
    if (verb === "grant-github") {
      if (typeof values.profile !== "string" || typeof values.repo !== "string" ||
        !Number.isSafeInteger(repoId) || repoId <= 0) {
        return fail("github_grant_invalid", sandboxGithubUsage, 2)
      }
      result = await operations.grantGithub(sandboxId, values.profile, { id: repoId, name: values.repo })
    } else {
      result = await operations.revokeGithub(sandboxId)
    }
    if (json) console.log(JSON.stringify({ ok: true, ...result }))
    else console.log(`GitHub access for ${sandboxId}: ${result.status}`)
    return result.status === "revocation-pending" ? 1 : 0
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code
    const safeCode = typeof code === "string" && /^(?:github_|sandbox_egress_credential_)[a-z_]+$/.test(code)
      ? code : "github_grant_operation_failed"
    return fail(safeCode, messages[safeCode] ?? "The sandbox GitHub grant operation failed.", 1)
  }
}
