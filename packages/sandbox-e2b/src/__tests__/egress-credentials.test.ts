import { mkdtemp, readdir, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { checkGithubNodeReachability, createE2bEgressCredentials } from "../egress-credentials.js"

const sdk = vi.hoisted(() => ({
  getInfo: vi.fn(),
  updateNetwork: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  destroy: vi.fn(),
  getSecret: vi.fn(),
}))

vi.mock("e2b", () => ({
  Sandbox: { getInfo: sdk.getInfo, updateNetwork: sdk.updateNetwork },
  SandboxNotFoundError: class SandboxNotFoundError extends Error {},
  Secret: {
    create: sdk.create, update: sdk.update, destroy: sdk.destroy,
    getInfo: sdk.getSecret, fill: (secret: { placeholder: string }) => secret.placeholder,
  },
}))

type Rules = Record<string, Array<{ transform: { headers: Record<string, string> } }>>
interface Network {
  allowOut: string[]
  denyOut: string[]
  rules?: Rules
}
const sandboxId = "synthetic-box"
const token = "synthetic-sentinel-credential"
const selectors = { allowOut: ["github.com", "api.github.com"], denyOut: ["10.0.0.0/8"] }

let directory: string
let network: Network
let paused: boolean
const secrets = new Map<string, { placeholder: string; value: string }>()

beforeEach(async () => {
  vi.resetAllMocks()
  secrets.clear()
  directory = await mkdtemp(join(tmpdir(), "egress-test-"))
  network = structuredClone(selectors)
  paused = false
  sdk.getInfo.mockImplementation(async () => {
    const visible = structuredClone(network)
    for (const host of Object.values(visible.rules ?? {})) {
      for (const rule of host) {
        const headers = rule.transform.headers
        for (const [name, value] of Object.entries(headers)) {
          if (value.includes("e2b.secrets.v2.")) delete headers[name]
        }
      }
    }
    return { sandboxId, state: paused ? "paused" : "running", network: visible }
  })
  sdk.updateNetwork.mockImplementation(async (_id: string, replacement: Network) => {
    if (paused) throw new Error("Cannot update a paused instance")
    network = structuredClone(replacement)
  })
  sdk.create.mockImplementation(async (name: string, value: string) => {
    const secret = { placeholder: `\${e2b.secrets.v2.synthetic-${secrets.size}}`, value }
    secrets.set(name, secret)
    return secret
  })
  sdk.getSecret.mockImplementation(async (name: string) => secrets.get(name))
  sdk.update.mockImplementation(async (name: string, value: string) => {
    const secret = secrets.get(name)
    if (!secret) throw new Error("Missing secret")
    secret.value = value
  })
  sdk.destroy.mockImplementation(async (name: string) => secrets.delete(name))
})

afterEach(async () => {
  await rm(directory, { recursive: true, force: true })
})

test("preserves network fields and uses matching process-only placeholders across rotation", async () => {
  const credential = createE2bEgressCredentials(directory)
  await credential.attachGithub(sandboxId, "grant", token)
  expect(network).toMatchObject(selectors)
  expect(sdk.create.mock.calls.every((args) => args[2].randomizedPlaceholder)).toBe(true)
  const env = await credential.processEnvironment(sandboxId)
  expect(network.rules?.["api.github.com"]?.[0]?.transform.headers.Authorization).toBe(`token ${env.GH_TOKEN}`)
  expect(env.GIT_CONFIG_VALUE_0).toBe(`Authorization: ${network.rules?.["github.com"]?.[0]?.transform.headers.Authorization}`)
  expect(env.NODE_EXTRA_CA_CERTS).toBe("/etc/ssl/certs/ca-certificates.crt")
  const basic = Buffer.from(`x-access-token:${token}`).toString("base64")
  expect(sdk.create.mock.calls.map(args => args[1])).toEqual([`Basic ${basic}`, token])
  expect(JSON.stringify({ network, env })).not.toContain(basic)
  expect(JSON.stringify({ network, env })).not.toContain(token)
  for (const filename of await readdir(directory)) {
    const saved = await readFile(join(directory, filename), "utf8")
    expect(saved).not.toContain(token)
    expect(saved).not.toContain("e2b.secrets")
  }
  await credential.rotateGithub(sandboxId, "grant", "rotated")
  expect(await credential.processEnvironment(sandboxId)).toEqual(env)
  expect(sdk.updateNetwork).toHaveBeenCalledTimes(1)
  await credential.destroyGithubSecrets(sandboxId, "grant")
  expect(await credential.removeGithubRules(sandboxId, "grant")).toBe("removed")
  expect(network).toEqual(selectors)
})

test("destroys while paused, cuts inherited rules and removes on wake after restart", async () => {
  const credential = createE2bEgressCredentials(directory)
  await credential.attachGithub(sandboxId, "grant", token)
  const fork = structuredClone(network)
  await expect(credential.assertForkAllowed(sandboxId)).rejects.toMatchObject({
    code: "sandbox_egress_credential_fork_refused",
  })
  paused = true
  await credential.destroyGithubSecrets(sandboxId, "grant")
  expect(await credential.removeGithubRules(sandboxId, "grant")).toBe("pending-removal")
  for (const config of [network, fork]) {
    const header = config.rules?.["github.com"]?.[0]?.transform.headers.Authorization
    expect([...secrets.values()].some(secret => secret.placeholder === header)).toBe(false)
  }
  paused = false
  const restarted = createE2bEgressCredentials(directory)
  expect(await restarted.prepareResumedSandbox(sandboxId, sandboxId)).toBe(false)
  expect(network).toEqual(selectors)
})

test("refuses unknown network configuration", async () => {
  sdk.getInfo.mockResolvedValue({ sandboxId, state: "running" })
  const credential = createE2bEgressCredentials(directory)
  await expect(credential.attachGithub(sandboxId, "grant", token)).rejects.toMatchObject({
    code: "sandbox_egress_credential_network_unknown",
  })
  expect(sdk.create).not.toHaveBeenCalled()
})

test("serializes concurrent attachment and rotation", async () => {
  const credential = createE2bEgressCredentials(directory)
  await Promise.all([
    credential.attachGithub(sandboxId, "grant", token),
    credential.rotateGithub(sandboxId, "grant", "rotated"),
  ])
  expect(network).toMatchObject(selectors)
  expect([...secrets.values()].some(secret => secret.value === "rotated")).toBe(true)
})

test("removes inherited credential rules from an instance without a binding", async () => {
  const credential = createE2bEgressCredentials(directory)
  await credential.attachGithub(sandboxId, "grant", token)
  sdk.getInfo.mockImplementation(async (id: string) => ({
    sandboxId: id, state: "running", network: structuredClone(network),
  }))
  expect(await credential.prepareResumedSandbox("new-box", "new-box")).toBe(false)
  expect(network).toEqual(selectors)
  await expect(credential.processEnvironment("new-box")).rejects.toMatchObject({
    code: "sandbox_egress_credential_inactive",
  })
})

test("keeps ordinary egress outside the exact HTTPS host transforms", async () => {
  const credential = createE2bEgressCredentials(directory)
  await credential.attachGithub(sandboxId, "grant", token)
  const requests = [
    ["https", "example.com"], ["http", "github.com"], ["https", "192.0.2.1"],
    ["ssh", "github.com"], ["dns", "api.github.com"], ["https", "child.github.com"],
  ]
  function fakeProxy(protocol: string, host: string, authorization: string) {
    const transform = protocol === "https" ? network.rules?.[host]?.[0]?.transform : undefined
    return transform?.headers.Authorization ?? authorization
  }
  for (const [protocol, host] of requests) {
    expect(fakeProxy(protocol!, host!, "original")).toBe("original")
  }
  expect(network).toMatchObject(selectors)
  expect(Object.keys(network.rules ?? {})).toEqual(["github.com", "api.github.com"])
})

test("uses a recorded default network without adding an allow-all selector", async () => {
  sdk.getInfo.mockResolvedValueOnce({ sandboxId, state: "running" })
    .mockResolvedValueOnce({ sandboxId, state: "running" })
  const credential = createE2bEgressCredentials(directory)
  await credential.recordDefaultNetwork(sandboxId)
  await credential.attachGithub(sandboxId, "grant", token)
  expect(Object.keys(network)).toEqual(["rules"])
})

test("refuses a live rule change before rotating or removing it", async () => {
  const credential = createE2bEgressCredentials(directory)
  await credential.attachGithub(sandboxId, "grant", token)
  network.rules!["github.com"] = [{ transform: { headers: { "X-Policy": "new-rule" } } }]
  await expect(credential.rotateGithub(sandboxId, "grant", "rotated")).rejects.toMatchObject({
    code: "sandbox_egress_credential_network_unknown",
  })
  await credential.destroyGithubSecrets(sandboxId, "grant")
  await expect(credential.removeGithubRules(sandboxId, "grant")).rejects.toMatchObject({
    code: "sandbox_egress_credential_network_unknown",
  })
  expect(secrets.size).toBe(0)
  expect(network.rules?.["github.com"]?.[0]?.transform.headers["X-Policy"]).toBe("new-rule")
})


test("relaunches the Node reachability probe with the system CA after a failed wake check", async () => {
  const run = vi.fn(async () => {})
  run.mockRejectedValueOnce(new Error("Synthetic certificate failure"))
  await checkGithubNodeReachability(run)
  expect(run).toHaveBeenCalledTimes(2)
  expect(run).toHaveBeenLastCalledWith(expect.stringContaining("https://api.github.com/"), {
    envs: { NODE_EXTRA_CA_CERTS: "/etc/ssl/certs/ca-certificates.crt" },
    timeoutMs: 15_000,
  })
})

test("retries an interrupted attach after verifying and clearing its partial rules", async () => {
  const credential = createE2bEgressCredentials(directory)
  sdk.updateNetwork.mockImplementationOnce(async (_id: string, replacement: Network) => {
    network = structuredClone(replacement)
    throw new Error("Synthetic lost update response")
  })
  await expect(credential.attachGithub(sandboxId, "grant", token)).rejects.toMatchObject({
    code: "sandbox_egress_credential_provider_failure",
  })
  expect(secrets.size).toBe(0)
  await credential.attachGithub(sandboxId, "grant", "replacement")
  expect(secrets.size).toBe(2)
  expect(network).toMatchObject(selectors)
})
