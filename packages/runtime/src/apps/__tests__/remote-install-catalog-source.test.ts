import { describe, expect, it } from "vitest"
import { appInstallInputSchema, pickAppInstallSourceFields } from "../remote-install.js"

/** `source` of the "YouTube Transcription" entry published in the public
 *  catalog at https://agentproto.sh/catalog/v1/apps.json — carries the
 *  descriptors a store client forwards next to the install fields. */
const PUBLIC_CATALOG_SOURCE = {
  kind: "agentapp",
  url: "https://github.com/agentproto/apps/releases/download/youtube-transcriber%400.1.1/youtube-transcriber-0.1.1.agentapp",
  sha256: "b928d0587b81fc13dc7e4786ffb689ea02f4050affbb59c90c45df2669458151",
  version: "0.1.1",
  size: 228056,
  archiveSha256: "0ccb47c48d5f1f8ef7ac70b165bae2e6203501c1e850a08028af26774ba16369",
} as const

describe("app_install source coming from the public catalog", () => {
  it("accepts the real public catalog entry source with size and archiveSha256", () => {
    const parsed = appInstallInputSchema.safeParse(PUBLIC_CATALOG_SOURCE)
    expect(parsed.success).toBe(true)
    expect(parsed.success && parsed.data).toEqual({
      url: PUBLIC_CATALOG_SOURCE.url,
      sha256: PUBLIC_CATALOG_SOURCE.sha256,
    })
  })

  it("still drops every catalog descriptor and keeps rejecting unknown keys", () => {
    const picked = pickAppInstallSourceFields(PUBLIC_CATALOG_SOURCE as unknown as Record<string, unknown>)
    expect(picked).toEqual({ url: PUBLIC_CATALOG_SOURCE.url, sha256: PUBLIC_CATALOG_SOURCE.sha256 })

    const typo = appInstallInputSchema.safeParse({ ...PUBLIC_CATALOG_SOURCE, archiveSha: PUBLIC_CATALOG_SOURCE.archiveSha256 })
    expect(typo.success).toBe(false)
  })
})
