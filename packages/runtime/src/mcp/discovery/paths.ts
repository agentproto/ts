/** OS and environment path resolution for discovery locations. */

import { join } from "node:path"
import type { McpPlatform, McpSourceContext } from "./contract.js"

export const mcpPlatform = (platform: NodeJS.Platform = process.platform): McpPlatform =>
  platform === "darwin" ? "macos" : platform === "win32" ? "windows" : "linux"

/** `$XDG_CONFIG_HOME` on Linux, `~/.config` elsewhere (the shared path vendors document). */
export const configDir = (ctx: McpSourceContext): string =>
  ctx.platform === "linux"
    ? ctx.env.XDG_CONFIG_HOME || join(ctx.home, ".config")
    : join(ctx.home, ".config")

/** `%APPDATA%` on Windows, falling back to `~/AppData/Roaming`. */
export const appDataDir = (ctx: McpSourceContext): string =>
  ctx.env.APPDATA || join(ctx.home, "AppData", "Roaming")

/** `%COPILOT_HOME%` or `~/.copilot`. */
export const copilotHomeDir = (ctx: McpSourceContext): string =>
  ctx.env.COPILOT_HOME || join(ctx.home, ".copilot")

export const macAppSupportDir = (ctx: McpSourceContext): string =>
  join(ctx.home, "Library", "Application Support")

export const homePath = (ctx: McpSourceContext, ...parts: string[]): string => join(ctx.home, ...parts)
