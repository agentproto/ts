import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import type { SandboxSpec } from "@agentproto/sandbox"

const { sandboxCreateMock } = vi.hoisted(() => ({ sandboxCreateMock: vi.fn() }))

vi.mock("e2b", () => ({
  Sandbox: { create: sandboxCreateMock },
  CommandExitError: class CommandExitError extends Error {},
  SandboxNotFoundError: class SandboxNotFoundError extends Error {},
  TemplateNotFoundError: class TemplateNotFoundError extends Error {
    constructor(message?: string) {
      super(message)
      this.name = "TemplateNotFoundError"
    }
  },
}))

function fakeSandbox() {
  return {
    sandboxId: "sbx_abc",
    getHost: vi.fn((port: number) => `sbx-abc-${port}.e2b.dev`),
    commands: { run: vi.fn(async () => ({})) },
    files: { read: vi.fn(async () => "test-daemon-token"), write: vi.fn(async () => ({})) },
    kill: vi.fn(async () => true),
  }
}

// Everything below derives from the generated SIZES (versions.json), so a
// re-publish or a plan-limit change never needs a test edit.
const { SIZES, DEFAULT_SIZE, DEFAULT_TEMPLATE, E2B_TEMPLATE_ENV, TEMPLATES, resolveTemplate, resolveUpdateCli } =
  await import("../provider.js")
type Size = keyof typeof SIZES
const entries = Object.entries(SIZES) as [Size, (typeof SIZES)[Size]][]
const available = entries.filter(([, preset]) => preset.available)
const unavailable = entries.filter(([, preset]) => !preset.available)

const okFetch = async (url: unknown, init?: RequestInit) => {
  if (String(url).includes("/sessions")) {
    const headers = init?.headers as Record<string, string> | undefined
    return headers?.Authorization
      ? { ok: true, status: 200 }
      : { ok: false, status: 401 }
  }
  return { ok: true, status: 200 }
}

describe("size presets (config.size)", () => {
  let fetchMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    sandboxCreateMock.mockReset()
    fetchMock = vi.fn().mockImplementation(okFetch) // daemon already up
    vi.stubGlobal("fetch", fetchMock)
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
  })

  const boot = async (config: Record<string, unknown>) => {
    const { e2bSandboxProvider } = await import("../provider.js")
    const spec: SandboxSpec = { provider: "e2b", config }
    return e2bSandboxProvider.boot(spec, { env: {} })
  }

  it("declares the default size as an available preset", () => {
    expect(SIZES[DEFAULT_SIZE].available).toBe(true)
    expect(available.length).toBeGreaterThan(0)
  })

  it("the default template is the portable stable alias, not an account-scoped id", () => {
    expect(DEFAULT_TEMPLATE).toBe(TEMPLATES.stable.alias)
    expect(DEFAULT_TEMPLATE).not.toBe(TEMPLATES.stable.id)
    expect(resolveTemplate({}, {})).toBe(TEMPLATES.stable.alias)
  })

  it.each(available)("size %s boots that preset's portable alias", async (name, preset) => {
    sandboxCreateMock.mockResolvedValue(fakeSandbox())
    await boot({ size: name })
    expect(sandboxCreateMock).toHaveBeenCalledWith(preset.alias, expect.anything())
    expect(sandboxCreateMock).not.toHaveBeenCalledWith(preset.id, expect.anything())
    expect(preset.alias).toBe(`${TEMPLATES.stable.alias}-${name}`)
  })

  it("no size and no template still boots the bare default template alias", async () => {
    sandboxCreateMock.mockResolvedValue(fakeSandbox())
    await boot({})
    expect(sandboxCreateMock).toHaveBeenCalledWith(DEFAULT_TEMPLATE, expect.anything())
    expect(resolveTemplate({}, {})).toBe(DEFAULT_TEMPLATE)
  })

  it("an explicit config.template wins over config.size and the env override", async () => {
    sandboxCreateMock.mockResolvedValue(fakeSandbox())
    await boot({ template: "my-template", size: available[0]![0] })
    expect(sandboxCreateMock).toHaveBeenCalledWith("my-template", expect.anything())
    expect(
      resolveTemplate(
        { template: "my-template", size: available[0]![0] },
        { [E2B_TEMPLATE_ENV]: "env-template" },
      ),
    ).toBe("my-template")
  })

  it("AGENTPROTO_E2B_TEMPLATE overrides the default template (not explicit config)", async () => {
    expect(resolveTemplate({}, { [E2B_TEMPLATE_ENV]: "env-template" })).toBe("env-template")
    expect(resolveTemplate({}, { [E2B_TEMPLATE_ENV]: "  env-template  " })).toBe("env-template")
    expect(resolveTemplate({}, { [E2B_TEMPLATE_ENV]: "   " })).toBe(DEFAULT_TEMPLATE)
    expect(resolveTemplate({ size: available[0]![0] }, { [E2B_TEMPLATE_ENV]: "env-template" })).toBe(
      available[0]![1].alias,
    )

    sandboxCreateMock.mockResolvedValue(fakeSandbox())
    vi.stubEnv(E2B_TEMPLATE_ENV, "env-template")
    await boot({})
    expect(sandboxCreateMock).toHaveBeenCalledWith("env-template", expect.anything())
  })

  it("a template-not-found 404 names the template and the account/team cause", async () => {
    const notFound = Object.assign(new Error("404: template 'agentproto-workstation' not found"), {
      statusCode: 404,
    })
    sandboxCreateMock.mockRejectedValue(notFound)
    await expect(boot({})).rejects.toThrow(
      /template "agentproto-workstation" was not found on this e2b account\/team \(404\)/,
    )
    await expect(boot({ template: "other-team-template" })).rejects.toThrow(
      /template "other-team-template" was not found on this e2b account\/team \(404\)/,
    )
    // the hint names the override knobs and the likely cause
    const err = await boot({}).then(
      () => null,
      (e: unknown) => e as Error,
    )
    expect(err?.message).toContain(E2B_TEMPLATE_ENV)
    expect(err?.message).toContain("config.template")
    expect(err?.message).toMatch(/account\/team/)
    expect(err?.message).toContain("agentproto-workstation")
    // non-404 failures pass through untouched
    sandboxCreateMock.mockRejectedValue(new Error("boom"))
    await expect(boot({})).rejects.toThrow(/^boom$/)
  })

  it("the TemplateNotFoundError SDK class gets the same clear message", async () => {
    const { TemplateNotFoundError } = await import("e2b")
    const Ctor = TemplateNotFoundError as unknown as new (message?: string) => Error
    sandboxCreateMock.mockRejectedValueOnce(new Ctor(`Template '${DEFAULT_TEMPLATE}' not found`))
    await expect(boot({})).rejects.toThrow(
      new RegExp(`template "${DEFAULT_TEMPLATE}" was not found on this e2b account/team`),
    )
  })

  it("an unknown size fails before any box is created, listing the valid sizes", async () => {
    await expect(boot({ size: "huge" })).rejects.toThrow(
      `unknown config.size "huge"; valid sizes: ${Object.keys(SIZES).join(", ")}`,
    )
    await expect(boot({ size: 8 })).rejects.toThrow(/unknown config.size 8; valid sizes:/)
    expect(sandboxCreateMock).not.toHaveBeenCalled()
  })

  it.skipIf(unavailable.length === 0)(
    "an unavailable size fails with the recorded e2b error instead of booting a smaller box",
    async () => {
      for (const [name, preset] of unavailable) {
        const reason = "unavailableReason" in preset ? preset.unavailableReason : ""
        expect(reason).not.toBe("")
        await expect(boot({ size: name })).rejects.toThrow(
          `size "${name}" (${preset.cpuCount} vCPU / ${preset.memoryMb} MB) is unavailable — e2b refused to create its template: ${reason}`,
        )
        // an explicit template still wins, even over an unavailable size
        expect(resolveTemplate({ size: name, template: "custom" })).toBe("custom")
      }
      expect(sandboxCreateMock).not.toHaveBeenCalled()
    },
  )

  it("a size template's recorded bake gates the boot install by alias or id", () => {
    for (const [, preset] of available) {
      if (preset.id === null) continue
      const proven = preset.baked.cli !== null
      expect(resolveUpdateCli({}, preset.id)).toBe(!proven)
      expect(resolveUpdateCli({}, preset.alias)).toBe(!proven)
    }
    if (TEMPLATES.stable.id !== null) {
      expect(resolveUpdateCli({}, TEMPLATES.stable.alias)).toBe(
        resolveUpdateCli({}, TEMPLATES.stable.id),
      )
    }
  })
})
