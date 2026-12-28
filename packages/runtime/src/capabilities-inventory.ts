/**
 * Compatibility facade for the capabilities inventory. The read-only source
 * readers and the rich catalogue builder live under `catalog/`; the exported
 * `computeCapabilitiesInventory` and its types keep their exact historical
 * shape for the `capabilities_inventory` MCP tool, its HTTP twin and existing
 * importers.
 */

export { buildCapabilitiesInventory as computeCapabilitiesInventory } from "./catalog/builder.js"
export { computeImportedReach } from "./catalog/mcp.js"

export type {
  CapabilitiesInventory,
  CapabilitiesInventoryAlsoNative,
  CapabilitiesInventoryDeps,
  CapabilitiesInventoryDiscoveredMcp,
  CapabilitiesInventoryImportedMcp,
  CapabilitiesInventoryMcp,
  CapabilitiesInventorySkills,
  ImportedMcpReach,
  SkillPackInventoryEntry,
  SkillsByHarnessEntry,
} from "./catalog/types.js"
