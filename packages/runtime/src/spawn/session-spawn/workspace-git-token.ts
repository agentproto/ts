import { KeychainStore, sharedSlotNote } from "@agentproto/auth"
import { CloudSpawnError } from "@agentproto/cloud-agent"

/** Read a workspace remote's git token. When it is missing here but a secret of
 *  that name remains in the shared slot of the default home, say so (existence
 *  only) instead of failing as if nothing had ever been stored. */
export async function readWorkspaceGitToken(ref: string): Promise<string | undefined> {
  const store = new KeychainStore()
  const value = (await store.read({ path: ref }))?.value
  if (value) return value
  const note = await sharedSlotNote({ path: ref }, "store the token again with `agentproto workspace remote set <slug> --token-stdin`.", store)
  if (note) {
    throw new CloudSpawnError(
      `the workspace remote's credentialRef "${ref}" has no stored token in this home.${note}`,
      "workspace.remote.credentialRef",
    )
  }
  return undefined
}
