import { createHash, randomUUID } from "node:crypto"
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import type { SandboxEgressCredentials } from "@agentproto/sandbox"
import { Sandbox, Secret, type SandboxNetworkUpdate } from "e2b"

const githubHost = "github.com"
const apiHost = "api.github.com"
const hosts = [githubHost, apiHost] as const

export const nodeTrustEnv = {
  NODE_EXTRA_CA_CERTS: "/etc/ssl/certs/ca-certificates.crt",
}

interface Binding {
  sandboxId: string
  credentialId: string
  networkDigest: string
  phase: "attaching" | "active" | "destroyed" | "removed"
}

export class E2bEgressCredentialError extends Error {
  constructor(readonly code: string, message: string) {
    super(message)
    this.name = "E2bEgressCredentialError"
  }
}

function refuseNetwork(): never {
  throw new E2bEgressCredentialError(
    "sandbox_egress_credential_network_unknown",
    "The sandbox network configuration cannot be safely preserved.",
  )
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex")
}

function names(binding: Binding): [string, string] {
  const key = digest(JSON.stringify([binding.sandboxId, binding.credentialId]))
  return [`github-git-${key}`, `github-api-${key}`]
}

export function scrubEgressPlaceholders(text: string): string {
  return text.replace(/\$\{e2b\.secrets\.v2\.[^}\s]+\}/g, "[redacted]")
}

function authHeaders(gitPlaceholder: string, apiPlaceholder: string) {
  return { [githubHost]: gitPlaceholder, [apiHost]: `token ${apiPlaceholder}` }
}

const options = () => ({ apiKey: process.env.E2B_API_KEY })

export function createE2bEgressCredentials(
  directory = join(process.env.AGENTPROTO_HOME ?? join(homedir(), ".agentproto"), "e2b-egress"),
) {
  const queued = new Map<string, Promise<unknown>>()
  const file = (id: string) => join(directory, `${digest(id)}.json`)

  function serialized<T>(id: string, action: () => Promise<T>): Promise<T> {
    const next = (queued.get(id) ?? Promise.resolve()).catch(() => undefined).then(action)
    queued.set(id, next)
    return next.finally(() => {
      if (queued.get(id) === next) queued.delete(id)
    }).catch((error: unknown) => {
      if (error instanceof E2bEgressCredentialError) throw error
      throw new E2bEgressCredentialError(
        "sandbox_egress_credential_provider_failure",
        "E2B could not complete the egress credential operation.",
      )
    })
  }

  async function read(id: string): Promise<Binding | undefined> {
    try {
      const binding: Binding = JSON.parse(await readFile(file(id), "utf8"))
      if (binding.sandboxId !== id) refuseNetwork()
      return binding
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
      throw error
    }
  }

  async function save(binding: Binding) {
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const staging = join(directory, randomUUID())
    await writeFile(staging, JSON.stringify(binding), { flag: "wx", mode: 0o600, flush: true })
    await rename(staging, file(binding.sandboxId))
  }

  async function getBinding(id: string, credentialId: string) {
    const binding = await read(id)
    if (!binding || binding.credentialId !== credentialId) {
      throw new E2bEgressCredentialError(
        "sandbox_egress_credential_binding_mismatch",
        "The credential is not bound to this sandbox instance.",
      )
    }
    return binding
  }

  async function live(id: string) {
    const info = await Sandbox.getInfo(id, options())
    if (info.sandboxId !== id) refuseNetwork()
    if (info.network === undefined) {
      const known = await readFile(join(directory, `${digest(id)}.default`), "utf8").catch(() => undefined)
      if (known === id) return { ...info, network: {} }
    }
    return info
  }

  function baseline(info: Awaited<ReturnType<typeof live>>, bound: boolean): SandboxNetworkUpdate {
    const network = info.network
    // A read cannot reconstruct a proxy password or a redacted rule.
    if (!network || network.egressProxy) refuseNetwork()
    const { allowOut, denyOut, dnsServers, rules } = network
    const preservedRules = Object.fromEntries(
      Object.entries(rules ?? {}).filter(([host]) => !bound || !hosts.includes(host as typeof hosts[number])),
    )
    for (const [host, entries] of Object.entries(preservedRules)) {
      if (hosts.includes(host as typeof hosts[number]) || entries.some(({ transform }) =>
        !transform?.headers || Object.keys(transform.headers).length === 0)) refuseNetwork()
    }
    return {
      ...(allowOut !== undefined ? { allowOut } : {}),
      ...(denyOut !== undefined ? { denyOut } : {}),
      ...(dnsServers !== undefined ? { dnsServers } : {}),
      ...(info.allowInternetAccess !== undefined ? { allowInternetAccess: info.allowInternetAccess } : {}),
      ...(Object.keys(preservedRules).length ? { rules: preservedRules } : {}),
    }
  }

  function checkedNetwork(info: Awaited<ReturnType<typeof live>>, binding: Binding) {
    const network = baseline(info, true)
    if (digest(JSON.stringify(network)) !== binding.networkDigest) refuseNetwork()
    return network
  }

  const capability = {
    attachGithub(id: string, credentialId: string, token: string) {
      return serialized(id, async () => {
        const previous = await read(id)
        if (previous && previous.phase !== "removed") refuseNetwork()
        const info = await live(id)
        if (info.state !== "running") refuseNetwork()
        const network = baseline(info, false)
        const binding: Binding = {
          sandboxId: id,
          credentialId,
          networkDigest: digest(JSON.stringify(network)),
          phase: "attaching",
        }
        await save(binding)
        try {
          const [git, api] = names(binding)
          const createOptions = { ...options(), randomizedPlaceholder: true }
          const gitSecret = await Secret.create(git, `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`, createOptions)
          const apiSecret = await Secret.create(api, token, createOptions)
          const headers = authHeaders(Secret.fill(gitSecret), Secret.fill(apiSecret))
          if (!isDeepStrictEqual(network, baseline(await live(id), false))) refuseNetwork()
          await Sandbox.updateNetwork(id, {
            ...network,
            rules: {
              ...network.rules,
              ...Object.fromEntries(hosts.map(host => [host, [{ transform: { headers: { Authorization: headers[host] } } }]])),
            },
          }, options())
          await save({ ...binding, phase: "active" })
        } catch (error) {
          const cleanup = await Promise.allSettled(names(binding).map(name => Secret.destroy(name, options())))
          if (cleanup.every(result => result.status === "fulfilled")) {
            await save({ ...binding, phase: "destroyed" })
          }
          throw error
        }
      })
    },
    rotateGithub(id: string, credentialId: string, token: string) {
      return serialized(id, async () => {
        const binding = await getBinding(id, credentialId)
        if (binding.phase !== "active") refuseNetwork()
        checkedNetwork(await live(id), binding)
        const [git, api] = names(binding)
        await Secret.update(git, `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`, options())
        await Secret.update(api, token, options())
      })
    },
    destroyGithubSecrets(id: string, credentialId: string) {
      return serialized(id, async () => {
        const binding = await getBinding(id, credentialId)
        if (binding.phase === "removed") return
        const results = await Promise.allSettled(names(binding).map(name => Secret.destroy(name, options())))
        if (results.some(result => result.status === "rejected")) throw new Error("Secret destruction failed")
        await save({ ...binding, phase: "destroyed" })
      })
    },
    removeGithubRules(id: string, credentialId: string) {
      return serialized(id, async () => {
        const binding = await getBinding(id, credentialId)
        if (binding.phase === "removed") return "removed" as const
        if (binding.phase !== "destroyed") refuseNetwork()
        const info = await live(id)
        if (info.state !== "running") return "pending-removal" as const
        await Sandbox.updateNetwork(id, checkedNetwork(info, binding), options())
        const confirmed = await live(id)
        if (hosts.some(host => confirmed.network?.rules?.[host] !== undefined)) return "pending-removal" as const
        checkedNetwork(confirmed, binding)
        await save({ ...binding, phase: "removed" })
        return "removed" as const
      })
    },
  }

  return {
    ...capability,
    async recordDefaultNetwork(id: string): Promise<void> {
      await mkdir(directory, { recursive: true, mode: 0o700 })
      await writeFile(join(directory, `${digest(id)}.default`), id, { mode: 0o600, flush: true })
    },
    async prepareResumedSandbox(id: string, actualId: string): Promise<boolean> {
      if (id !== actualId) refuseNetwork()
      const binding = await read(id)
      if (!binding || binding.phase === "removed") {
        return serialized(id, async () => {
          if ((await read(id))?.phase === "active") refuseNetwork()
          const info = await live(id)
          const rules = info.network?.rules
          const inherited = hosts.filter(host => rules?.[host]?.some(rule => {
            const headers = rule.transform?.headers
            return !headers || Object.keys(headers).length === 0 ||
              Object.values(headers).some(value => value.includes("${e2b.secrets.v2."))
          }))
          if (!inherited.length) return false
          if (inherited.length !== hosts.length) refuseNetwork()
          const network = baseline(info, true)
          await Sandbox.updateNetwork(id, network, options())
          const confirmed = await live(id)
          if (hosts.some(host => confirmed.network?.rules?.[host] !== undefined)) refuseNetwork()
          return false
        })
      }
      if (binding.phase === "destroyed") {
        if (await capability.removeGithubRules(id, binding.credentialId) !== "removed") refuseNetwork()
        return false
      }
      return serialized(id, async () => {
        if ((await read(id))?.phase !== "active") refuseNetwork()
        checkedNetwork(await live(id), binding)
        return true
      })
    },
    assertForkAllowed(id: string): Promise<void> {
      return serialized(id, async () => {
        const binding = await read(id)
        if (binding && binding.phase !== "removed") {
          throw new E2bEgressCredentialError(
            "sandbox_egress_credential_fork_refused",
            "Revoke the sandbox egress credential before forking this sandbox.",
          )
        }
      })
    },
    processEnvironment(id: string): Promise<Record<string, string>> {
      return serialized(id, async () => {
        const binding = await read(id)
        if (!binding || binding.phase !== "active") {
          throw new E2bEgressCredentialError(
            "sandbox_egress_credential_inactive",
            "The sandbox has no active GitHub egress credential.",
          )
        }
        checkedNetwork(await live(id), binding)
        const [git, api] = names(binding)
        const readOptions = { ...options(), includePlaceholder: true }
        const gitPlaceholder = Secret.fill(await Secret.getInfo(git, readOptions))
        const apiPlaceholder = Secret.fill(await Secret.getInfo(api, readOptions))
        const headers = authHeaders(gitPlaceholder, apiPlaceholder)
        return {
          ...nodeTrustEnv,
          GH_TOKEN: apiPlaceholder,
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "http.https://github.com/.extraHeader",
          GIT_CONFIG_VALUE_0: `Authorization: ${headers[githubHost]}`,
        }
      })
    },
  } satisfies SandboxEgressCredentials & {
    recordDefaultNetwork(id: string): Promise<void>
    prepareResumedSandbox(id: string, actualId: string): Promise<boolean>
  }
}
