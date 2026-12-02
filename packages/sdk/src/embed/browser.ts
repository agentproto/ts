/**
 * `@agentproto/sdk/embed/browser` (experimental, for first-party products such
 * as Bureau): browser providers (`defineBrowser`, registry, capabilities),
 * the browser process helpers and the browser-profile consent / session
 * layer. Bundled from `@agentproto/driver-browser`, `@agentproto/browser-process`
 * and `@agentproto/browser-profiles` (internal). May change in a minor release.
 */
export * from "@agentproto/driver-browser"
export * from "@agentproto/browser-process"
export * from "@agentproto/browser-profiles"
// Both packages export it (browser-profiles re-exports the driver-browser
// class); name the source so the re-export is not ambiguous.
export { BrowserProfileRefusedError } from "@agentproto/driver-browser"
