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
  it("offers one picker for the public catalog, with featured apps first after the App Store", async () => {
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
      { value: "@example/featured", label: "Featured", default: false },
      { value: CHAT_ID, label: "Control Center", default: false },
    ])
  })

  it("installs only the App Store under --yes and skips it when already installed", async () => {
    for (const installed of [false, true]) {
      const setup = createFakeSetup(ctxWith([CHAT, { ...STORE, installed }]), { steps: [appsStep] })
      await runSetupWizard({ yes: true, dryRun: false, json: false }, setup.deps)

      expect(setup.prompts).toEqual([])
      expect(setup.calls).toEqual(installed ? [] : [`appInstallFromCatalog ${STORE_ID}`])
    }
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
