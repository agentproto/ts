/**
 * EXPERIMENTAL. What the machine keeps about entitlements, under
 * `<agentproto home>/entitlements/`: one record per app (its token) and, in
 * `publishers/`, one record per publisher the user confirmed (its keys).
 */

import { join } from "node:path"
import { canonicalAppId } from "@agentproto/apps"
import { agentprotoHome } from "../../agentproto-home.js"
import { readEntitlementKeys, type EntitlementKey } from "../entitlement-keys.js"
import { createPrivateRecords } from "./private-records.js"

export type StoredToken =
  | { readonly status: "absent" }
  | { readonly status: "unreadable" }
  | { readonly status: "ok"; readonly token: string }

export type RetainedKeys =
  | { readonly status: "absent" }
  | { readonly status: "unreadable" }
  | { readonly status: "ok"; readonly keys: readonly EntitlementKey[] }

export interface EntitlementStore {
  /** The token is a secret: never put it in a log, an error or a tool result. */
  readToken(appId: string): Promise<StoredToken>
  writeToken(appId: string, token: string): Promise<void>
  /** Forget the entitlement of an app; whether there was one. */
  removeToken(appId: string): Promise<boolean>
  readPublisherKeys(catalogUrl: string): Promise<RetainedKeys>
  /** The catalog addresses of the publishers the user confirmed. */
  listPublishers(): Promise<string[]>
  writePublisherKeys(catalogUrl: string, keys: readonly EntitlementKey[]): Promise<void>
}

export function defaultEntitlementsDir(): string {
  return join(agentprotoHome(), "entitlements")
}

export function createEntitlementStore(dir: string = defaultEntitlementsDir()): EntitlementStore {
  const apps = createPrivateRecords(dir)
  const publishers = createPrivateRecords(join(dir, "publishers"))
  return {
    async readToken(appId) {
      const read = await apps.read(canonicalAppId(appId))
      if (read.status !== "ok") return read
      const { token } = read.value
      return typeof token === "string" ? { status: "ok", token } : { status: "unreadable" }
    },
    writeToken: (appId, token) => apps.write(canonicalAppId(appId), { token }),
    removeToken: appId => apps.remove(canonicalAppId(appId)),
    async readPublisherKeys(catalogUrl) {
      const read = await publishers.read(catalogUrl)
      if (read.status !== "ok") return read
      const { keys, warnings } = readEntitlementKeys(read.value.keys)
      return warnings.length > 0 || keys.length === 0 ? { status: "unreadable" } : { status: "ok", keys }
    },
    listPublishers: () => publishers.list(),
    async writePublisherKeys(catalogUrl, keys) {
      await publishers.write(catalogUrl, { keys: keys.map(({ keyId, publicKey }) => ({ keyId, publicKey })) })
    },
  }
}
