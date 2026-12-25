/** The release this CLI counts as for an app's `requires.agentproto`: what its
 *  build is about to become (`scripts/pending-release.mjs`), else its version. */
export function hostRelease(): string | undefined {
  if (typeof __CLI_RELEASE__ === "string" && __CLI_RELEASE__ !== "") return __CLI_RELEASE__
  return typeof __CLI_VERSION__ === "string" ? __CLI_VERSION__ : undefined
}
