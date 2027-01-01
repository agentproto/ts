/**
 * `defaults.render` — the settings of `page_render`, the daemon-side screenshot
 * and PDF relay (`packages/runtime/src/render/`).
 *
 * Both keys are the operator's: the tool's whole point is that an agent no longer
 * needs to know a browser path or a flag, so it must not be able to widen the
 * addresses it may reach on its own.
 */
import { z } from "zod"
import type { ConfigKeyEntry } from "./config-schema.js"

/** `defaults.render`: `allowPrivateUrls` (false) and `disabled` (false). */
export const renderDefaultsConfigSchema = z
  .object({
    /** Render a URL that resolves to a local, link-local or private address. */
    allowPrivateUrls: z.boolean().optional(),
    /** Leave `page_render` out of the daemon's tool surface entirely. */
    disabled: z.boolean().optional(),
  })
  .passthrough()
  .optional()

export const RENDER_CONFIG_KEYS: readonly ConfigKeyEntry[] = [
  {
    path: "defaults.render.allowPrivateUrls",
    schema: z.boolean(),
    apply: "hot",
    writable: true,
    section: "defaults",
    label: "page_render: allow private addresses",
    default: false,
    help: "Whether page_render may render a URL that resolves to a local, link-local or private address, or whose host is local by construction (.local, .internal, .localhost). False by default: only public http(s) pages are rendered. Set it on a workstation that renders pages served by a development server on this machine. Ports 22, 23 and 6379 and URLs carrying credentials stay refused either way. This key is the operator's; an agent cannot set it.",
  },
  {
    path: "defaults.render.disabled",
    schema: z.boolean(),
    apply: "restart",
    writable: true,
    section: "defaults",
    label: "page_render: disabled",
    default: false,
    help: "Leave the page_render tool out of the daemon's tool surface entirely. False by default: page_render is what a sandboxed agent calls for a screenshot or a PDF, instead of launching a browser that is killed by its own sandbox. Read when the tool surface is registered, so a change applies on the next /mcp session.",
  },
]
