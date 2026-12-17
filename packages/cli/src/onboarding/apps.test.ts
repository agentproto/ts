import { DEFAULT_CATALOG_SOURCE_URL } from "@agentproto/runtime/app-catalog"
import { describe, it, expect } from "vitest"
import { appsStep } from "./steps/apps.js"
import type { StepCatalogEntry } from "./types.js"
import { runSetupWizard } from "./wizard.js"
import { createFakeContext } from "./__fixtures__/fake-context.js"
import { createFakeSetup } from "./__fixtures__/fake-setup.js"

const STORE_ID = "@agentproto/app-store"
const CHAT_ID = "@agentproto/session-chat"
const STORE: StepCatalogEntry = {
  appId: STORE_ID,
  name: "App Store",
  catalogUrl: DEFAULT_CATALOG_SOURCE_URL,
  source: { kind: "agentapp", url: "https://example.test/app-store.agentapp" },
}
const CHAT: StepCatalogEntry = { ...STORE, appId: CHAT_ID, name: "Control Center" }

function ctxWith(catalog: StepCatalogEntry[] | null) {
  return createFakeContext({ sources: { appCatalog: async () => catalog } })
}

describe("setup app selection", () => {
  it("offers one picker for the public catalog, preselecting App Store and Control Center with featured apps next", async () => {
    const ctx = ctxWith([
      CHAT,
      { ...STORE, appId: "@example/featured", name: "Featured", featured: true },
      STORE,
      { ...STORE, appId: "@example/installed", installed: true },
      { ...STORE, appId: "@example/local", source: undefined },
      { ...STORE, appId: "@example/hosted", source: { kind: "hosted" } },
      { ...STORE, appId: "@example/other", catalogUrl: "https://example.test/catalog.json" },
    ])
    const actions = await appsStep.plan!(await appsStep.detect(ctx), ctx, new Map())

    expect(actions).toHaveLength(1)
    expect(actions[0]?.choices).toEqual([
      { value: STORE_ID, label: "App Store", default: true },
      { value: CHAT_ID, label: "Control Center", default: true },
      { value: "@example/featured", label: "Featured", default: false },
    ])
  })

  it("preselects an entry listed under the old Control Center id", async () => {
    const LEGACY_ID = "@agentik/session-chat"
    const setup = createFakeSetup(ctxWith([{ ...CHAT, appId: LEGACY_ID }]), { steps: [appsStep] })
    await runSetupWizard({ yes: true, dryRun: false, json: false }, setup.deps)

    expect(setup.prompts).toEqual([])
    expect(setup.calls).toEqual([`appInstallFromCatalog ${LEGACY_ID}`])
  })

  it("installs both preselected apps under --yes and skips installed ones", async () => {
    const combos = [
      [false, false],
      [true, false],
      [false, true],
      [true, true],
    ] as const
    for (const [storeInstalled, chatInstalled] of combos) {
      const catalog = [
        { ...CHAT, installed: chatInstalled },
        { ...STORE, installed: storeInstalled },
      ]
      const setup = createFakeSetup(ctxWith(catalog), { steps: [appsStep] })
      await runSetupWizard({ yes: true, dryRun: false, json: false }, setup.deps)

      const expected = [
        ...(storeInstalled ? [] : [`appInstallFromCatalog ${STORE_ID}`]),
        ...(chatInstalled ? [] : [`appInstallFromCatalog ${CHAT_ID}`]),
      ]
      expect(setup.prompts).toEqual([])
      expect(setup.calls).toEqual(expected)
    }
  })

  it("does not preselect an app just because it is featured", async () => {
    const setup = createFakeSetup(ctxWith([CHAT, { ...STORE, appId: "@example/featured", featured: true }]), {
      steps: [appsStep],
    })
    await runSetupWizard({ yes: true, dryRun: false, json: false }, setup.deps)

    expect(setup.calls).toEqual([`appInstallFromCatalog ${CHAT_ID}`])
  })

  it("allows the App Store to be deselected interactively", async () => {
    const setup = createFakeSetup(ctxWith([STORE, CHAT]), {
      steps: [appsStep],
      interactive: true,
      answers: [[CHAT_ID]],
    })
    await runSetupWizard({ yes: false, dryRun: false, json: false }, setup.deps)

    expect(setup.prompts).toEqual(["multiselect Choose apps to install"])
    expect(setup.calls).toEqual([`appInstallFromCatalog ${CHAT_ID}`])
  })

  it("continues after an install fails and reports each result", async () => {
    const setup = createFakeSetup(ctxWith([CHAT, STORE]), {
      steps: [appsStep],
      interactive: true,
      answers: [[CHAT_ID, STORE_ID]],
      codes: { [`appInstallFromCatalog ${STORE_ID}`]: 1 },
    })
    const { report } = await runSetupWizard({ yes: false, dryRun: false, json: false }, setup.deps)

    expect(setup.calls).toEqual([`appInstallFromCatalog ${STORE_ID}`, `appInstallFromCatalog ${CHAT_ID}`])
    expect(report.applied[0]).toMatchObject({
      status: "failed",
      detail: "App Store: install failed (exit 1) · Control Center: installed",
    })
  })

  it("skips the picker when the catalog is unavailable", async () => {
    const setup = createFakeSetup(ctxWith(null), { steps: [appsStep], interactive: true })
    await runSetupWizard({ yes: false, dryRun: false, json: false }, setup.deps)

    expect(setup.prompts).toEqual([])
    expect(setup.calls).toEqual([])
    expect(setup.logs).toContain("success Apps  catalog unavailable")
  })
})

async function choicesFor(catalog: StepCatalogEntry[]) {
  const ctx = ctxWith(catalog)
  const actions = await appsStep.plan!(await appsStep.detect(ctx), ctx, new Map())
  return actions[0]?.choices ?? []
}

describe("app cards in the setup picker", () => {
  it("tells what each app does, what it costs and what it needs", async () => {
    const choices = await choicesFor([
      {
        ...STORE,
        description: "Browse, install and update agentproto apps. Projects the catalog into one storefront.",
        license: { kind: "free" },
      },
      {
        ...CHAT,
        description: "A control center for your daemon's sessions. Follow them live from your phone.",
        license: { kind: "free" },
        requires: { browser: true, fs: true },
      },
    ])

    expect(choices).toEqual([
      {
        value: STORE_ID,
        label: "App Store",
        hint: "Browse, install and update agentproto apps. · free",
        default: true,
      },
      {
        value: CHAT_ID,
        label: "Control Center",
        hint: "A control center for your daemon's sessions. · free · needs browser, filesystem",
        default: true,
      },
    ])
  })

  it("keeps the card to the description's first sentence, not the paragraph", async () => {
    const [choice] = await choicesFor([
      { ...CHAT, description: "A control center for your daemon's sessions. List every running one." },
    ])

    expect(choice?.hint).toBe("A control center for your daemon's sessions.")
  })

  it("names the secrets an app needs and a paid app's cost", async () => {
    const choices = await choicesFor([
      { ...CHAT, description: "Bench models.", license: { kind: "paid" } },
      { ...STORE, description: "Transcribe videos.", requires: { secrets: ["OPENROUTER_API_KEY"] } },
    ])

    const hints = Object.fromEntries(choices.map(c => [c.value, c.hint]))
    expect(hints).toEqual({
      [CHAT_ID]: "Bench models. · paid",
      [STORE_ID]: "Transcribe videos. · needs secrets OPENROUTER_API_KEY",
    })
  })

  it("clips a listing that would run past the line", async () => {
    const [choice] = await choicesFor([
      { ...CHAT, description: "A very long description that keeps going well past the limit".repeat(2) },
    ])

    expect(choice?.hint?.length).toBeLessThanOrEqual(64)
    expect(choice?.hint?.endsWith("…")).toBe(true)
  })

  it("keeps what the app needs when the line has to give", async () => {
    const secrets = ["OPENROUTER_API_KEY", "ANOTHER_FAIRLY_LONG_SECRET_NAME"]
    const [choice] = await choicesFor([
      {
        ...CHAT,
        description: "Bench models across every provider you have connected, side by side.",
        license: { kind: "free" },
        requires: { secrets },
      },
    ])

    const hint = choice?.hint ?? ""
    expect(hint.length).toBeLessThanOrEqual(110)
    expect(hint.endsWith(`needs secrets ${secrets.join(", ")}`)).toBe(true)
    expect(hint.startsWith("Bench models across every provider")).toBe(true)
  })

  it("drops the description rather than cut what the app needs", async () => {
    const secrets = [
      "A_SECRET_NAME_LONG_ENOUGH_TO_OVERFLOW_THE_WHOLE_CARD_BY_ITSELF_ALONE",
      "AND_A_SECOND_SECRET_NAME_THAT_IS_ALSO_RATHER_LONG",
    ]
    const [choice] = await choicesFor([
      { ...CHAT, description: "Bench models.", requires: { secrets } },
    ])

    const hint = choice?.hint ?? ""
    expect(hint.startsWith("needs secrets")).toBe(true)
    expect(hint).not.toContain("Bench")
  })

  it("offers a bare label for an entry that carries no listing at all", async () => {
    const [choice] = await choicesFor([CHAT])

    expect(choice).toEqual({ value: CHAT_ID, label: "Control Center", default: true })
  })
})

describe("app checks: versions, updates and replacements", () => {
  it("shows installed and available versions in the checks", async () => {
    const ctx = ctxWith([
      { ...STORE, version: "0.3.5" },
      { ...CHAT, version: "0.1.29", installedVersion: "0.1.29", installed: true },
    ])
    const checks = await appsStep.detect(ctx)

    expect(checks.find(c => c.data?.appId === STORE_ID)).toMatchObject({
      status: "warn",
      detail: "available v0.3.5",
      data: { appId: STORE_ID, version: "0.3.5" },
    })
    expect(checks.find(c => c.data?.appId === CHAT_ID)).toMatchObject({
      status: "ok",
      detail: "installed v0.1.29",
      data: { appId: CHAT_ID, version: "0.1.29", installedVersion: "0.1.29" },
    })
  })

  it("reports plain installed when the catalog does not know the installed version", async () => {
    const ctx = ctxWith([{ ...CHAT, version: "0.1.29", installed: true }])
    const [check] = await appsStep.detect(ctx)

    expect(check).toMatchObject({
      status: "ok",
      detail: "installed",
      data: { appId: CHAT_ID, version: "0.1.29" },
    })
  })

  it("flags updateAvailable and names both versions", async () => {
    const ctx = ctxWith([
      {
        ...CHAT,
        version: "0.1.29",
        installed: true,
        updateAvailable: true,
        installedVersion: "0.1.17",
      },
    ])
    const [check] = await appsStep.detect(ctx)

    expect(check).toMatchObject({
      status: "ok",
      detail: "installed v0.1.17 · update available v0.1.29",
      data: {
        appId: CHAT_ID,
        installedVersion: "0.1.17",
        updateAvailable: true,
      },
    })
  })

  it("offers the successor when the legacy id is installed", async () => {
    const LEGACY_ID = "@agentik/session-chat"
    const catalog = [
      { ...CHAT, version: "0.1.29", featured: true, replaces: LEGACY_ID },
      { appId: LEGACY_ID, name: "Control Center", installed: true },
      STORE,
    ]
    const ctx = ctxWith(catalog)
    const checks = await appsStep.detect(ctx)

    expect(checks.find(c => c.data?.appId === CHAT_ID)).toMatchObject({
      status: "warn",
      detail: "available v0.1.29 · successor for installed @agentik/session-chat",
      data: { appId: CHAT_ID, replacementFor: LEGACY_ID },
    })
    const setup = createFakeSetup(ctx, { steps: [appsStep] })
    await runSetupWizard({ yes: true, dryRun: false, json: false }, setup.deps)
    expect(setup.calls).toEqual([
      `appInstallFromCatalog ${STORE_ID}`,
      `appInstallFromCatalog ${CHAT_ID}`,
    ])
  })
})
