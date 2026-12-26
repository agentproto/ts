import type { AppCatalogEntry } from "../catalog.js"
import type { InstalledForUpdate, InstallLicensing } from "../entitled/licensing.js"
import { stageAgentApp, stageGitApp, type StagedApp } from "../remote-install.js"

/** Fetch the package of a catalog entry into a temporary folder, with the
 *  entitlement when the app is paid. Nothing is installed. */
export async function stageCatalogEntry(
  { entry, catalogUrl }: { readonly entry: AppCatalogEntry; readonly catalogUrl: string },
  { appsDir, licensing, update }: { readonly appsDir: string; readonly licensing: InstallLicensing; /** The installed app this is an update of. */ readonly update?: InstalledForUpdate },
): Promise<StagedApp> {
  const { appId, source: s } = entry
  if (entry.entitlement !== undefined) {
    return licensing.stage({ appsDir, appId, ...(s.kind === "agentapp" ? { version: s.version } : {}), catalogUrl, ...(update ? { update } : {}) })
  }
  if (s.kind === "agentapp") {
    return stageAgentApp({ appsDir, url: s.url, expectedSha256: s.sha256, announced: { appId, version: s.version, ...(s.archiveSha256 !== undefined ? { archiveSha256: s.archiveSha256 } : {}) } })
  }
  if (s.kind === "git") {
    return stageGitApp({
      appsDir,
      url: s.url,
      ...(s.ref !== undefined ? { ref: s.ref } : {}),
      ...(s.subdir !== undefined ? { subdir: s.subdir } : {}),
      expectedSha: s.sha,
    })
  }
  throw new Error(`the catalog entry for "${appId}" has no remote source`)
}
