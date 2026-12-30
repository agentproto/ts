import { readFileSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { resolve } from "node:path"
import { resolveInstalledAppId } from "@agentproto/apps"
import { CONFIG_FILE_PATH } from "../config/save-config.js"
import { parseLinkPolicyText, type LinkPolicy } from "./settings.js"

const enabledConfigPaths = new Set<string>()

const warnedOverrides = new WeakMap<object, Set<string>>()

export function warnUninstalledLinkOverrides(policy: LinkPolicy, registry: { getApp(id: string): unknown }): void {
  if (policy.state !== "on") return
  let warned = warnedOverrides.get(registry)
  if (!warned) warnedOverrides.set(registry, warned = new Set())
  for (const key of Object.keys(policy.overrides)) {
    if (warned.has(key) || resolveInstalledAppId(registry, key) !== undefined) continue
    warned.add(key)
    console.warn(`App link policy override ${JSON.stringify(key)} matches no installed app.`)
  }
}

function readPolicyText(path: string, raw: string): LinkPolicy {
  const { parsed, policy } = parseLinkPolicyText(raw)
  if (!parsed) return enabledConfigPaths.has(path) ? { state: "invalid" } : policy
  if (policy.state === "on") enabledConfigPaths.add(path)
  if (policy.state === "off") enabledConfigPaths.delete(path)
  return policy
}

function policyReadError(path: string, error: unknown): LinkPolicy {
  // An enabled policy ends only with a readable file that no longer has it: a file being replaced is missing for a moment.
  return { state: (error as NodeJS.ErrnoException).code === "ENOENT" && !enabledConfigPaths.has(path) ? "off" : "invalid" }
}

export async function readLinkPolicy(path = CONFIG_FILE_PATH()): Promise<LinkPolicy> {
  const resolvedPath = resolve(path)
  try {
    return readPolicyText(resolvedPath, await readFile(path, "utf8"))
  } catch (error) {
    return policyReadError(resolvedPath, error)
  }
}

export function readLinkPolicySync(path = CONFIG_FILE_PATH()): LinkPolicy {
  const resolvedPath = resolve(path)
  try {
    return readPolicyText(resolvedPath, readFileSync(path, "utf8"))
  } catch (error) {
    return policyReadError(resolvedPath, error)
  }
}

export async function legacyApprovalLinkRefusal(): Promise<string | undefined> {
  const policy = await readLinkPolicy()
  if (policy.state === "invalid") return "Fix the host app link policy settings."
  if (policy.state === "on") return "Open it in the paired browser."
  return undefined
}
