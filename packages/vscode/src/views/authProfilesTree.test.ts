import { describe, expect, it, vi } from "vitest"

import type { DaemonClient } from "../client/daemonClient.js"
import { AuthProfilesTreeProvider } from "./authProfilesTree.js"

describe("AuthProfilesTreeProvider", () => {
  it("renders a router model's variable-priced route explicitly in its tooltip", async () => {
    const client = {
      listProviderPresets: vi.fn(async () => []),
      catalogModels: vi.fn(async () => ({
        vendors: [
          {
            vendor: "openrouter",
            products: [
              {
                product: "auto",
                routes: [
                  {
                    route: "openrouter",
                    ref: "openrouter/auto",
                    baseUrl: null,
                    pricing: { inPer1M: 0, outPer1M: 0, variablePricing: true },
                    runnable: true,
                    eligibleProfiles: [],
                    adapterModes: [],
                    adapters: [],
                    curated: true,
                  },
                ],
              },
            ],
          },
        ],
      })),
      listAuthProfiles: vi.fn(async () => []),
      llmEndpointStatus: vi.fn(async () => null),
      llmEndpointListLinks: vi.fn(async () => ({ links: {} })),
    } as unknown as DaemonClient
    const tree = new AuthProfilesTreeProvider(client)
    await vi.waitFor(() => expect(client.llmEndpointListLinks).toHaveBeenCalled())
    try {
      const item = tree.getTreeItem({
        kind: "router-model",
        model: { id: "openrouter/auto", ownedBy: "openrouter" },
      })
      const tip = (item.tooltip as { value: string }).value
      expect(tip).toContain("- Pricing: variable pricing")
      expect(tip).not.toContain("$0")
      expect(item.description).toBe("openrouter · variable pricing")
    } finally {
      tree.dispose()
    }
  })
})
