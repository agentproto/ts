/** Host-only capability. Implementations must scope each credential to one
 * sandbox instance and must never return the raw token. Only
 * processEnvironment returns placeholders, which callers must treat as sensitive. */
export interface SandboxEgressCredentials {
  attachGithub(sandboxId: string, credentialId: string, token: string): Promise<void>
  rotateGithub(sandboxId: string, credentialId: string, token: string): Promise<void>
  /** Sensitive placeholder environment for a newly launched Git or GitHub CLI process. */
  processEnvironment(sandboxId: string): Promise<Record<string, string>>
  assertForkAllowed(sandboxId: string): Promise<void>
  destroyGithubSecrets(sandboxId: string, credentialId: string): Promise<void>
  removeGithubRules(
    sandboxId: string,
    credentialId: string,
  ): Promise<"removed" | "pending-removal">
}

export class SandboxEgressCredentialUnsupportedError extends Error {
  readonly code = "sandbox_egress_credential_unsupported"

  constructor() {
    super("This sandbox provider does not support egress credentials.")
    this.name = "SandboxEgressCredentialUnsupportedError"
  }
}

/** Resolve the capability before minting credentials on the trusted host. */
export function requireSandboxEgressCredentials(
  provider: { readonly egressCredentials?: SandboxEgressCredentials },
): SandboxEgressCredentials {
  if (!provider.egressCredentials) {
    throw new SandboxEgressCredentialUnsupportedError()
  }
  return provider.egressCredentials
}
