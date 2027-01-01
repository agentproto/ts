import { defineToolFamilyDoc } from "./types.js"

/**
 * Sources: `render/page-render.ts` (registration, schema, queue and rate limit),
 * `render/page-source.ts` (which files, which names), `render/page-url.ts` (which
 * addresses), `render/chrome-render.ts` (the engine), `render/errors.ts` (the
 * refusals).
 */
export const renderToolDoc = defineToolFamilyDoc({
  family: "render",
  title: "Screenshots and PDFs of a page",
  summary:
    "Render a page to a PNG or a PDF with the daemon's own headless browser, outside the agent's sandbox, and get the file in the working directory.",
  whenToUse: [
    "Take a screenshot or a PDF of a page while running in a session that sandboxes its own commands: launching a browser there aborts and makes the user's machine show a crash dialog.",
    "Render an HTML file the session just wrote, or a public http(s) page, without knowing where a browser binary is or which flags it needs.",
  ],
  workflow: [
    "Write the page inside the session's working directory, or pick the public http(s) URL to render.",
    "Call `page_render` with `source`, `format` (`png` or `pdf`) and `out`. The daemon launches `chrome-headless-shell` with a throwaway profile and writes the result.",
    "Read `path` from the result — relative to the working directory — and open the file with `file_read` (base64 for a PNG) or hand it to the next step.",
  ],
  cliCommands: [],
  seeAlso: ["fs", "browser"],
  tools: {
    page_render: {
      effect: "write",
      examples: [
        {
          label: "Screenshot a page the session wrote",
          args: { source: "docs/preview.html", format: "png", out: "preview" },
          outcome: "Writes `preview.png` in the working directory; returns `{ path: \"preview.png\", format: \"png\", bytes, width, height, durationMs }`.",
        },
        {
          label: "Whole page, wider viewport",
          args: { source: "report.html", format: "png", out: "report.png", fullPage: true, width: 1440 },
          outcome: "A PNG as tall as the document, 1440 CSS pixels wide.",
        },
        {
          label: "Printable PDF of a public page",
          args: { source: "https://example.com/report", format: "pdf", out: "report", landscape: true },
          outcome: "Writes `report.pdf`; background graphics are printed unless `printBackground: false`.",
        },
      ],
      returns:
        "`path` (relative to the working directory), `format`, `bytes`, `width`/`height` (the PNG's pixels, or the CSS viewport for a PDF), `blocked` (how many of the page's own loads the policy refused) and `durationMs`. A call with no calling session also gets `absolutePath`.",
      pitfalls: [
        "A file source must sit in the calling session's working directory and open with a doctype or `<html`; anything else is `render:not_a_file`, `render:path_outside_workspace` or `render:not_html`.",
        "`out` is a plain file name in that directory (no separator) and an existing file is only replaced with `overwrite: true`. A source page is capped at 5 MB, a rendered file at 20 MB.",
        "A URL must be http(s), without credentials, on a port other than 22, 23 or 6379, and must not resolve to a local, link-local or private address (nor a `.local`, `.internal` or `.localhost` name) unless the operator set `defaults.render.allowPrivateUrls`; a session confined without a network renders files only.",
        "One render runs at a time per session (a second waits up to 60 s, then `render:busy`) and ten per minute (`render:rate_limited`).",
        "The page's own loads are checked before they are fetched — a file outside the working directory, or a local or private address, is refused whatever the page asks (image, frame, stylesheet, script, request) and `blocked` counts them. The check runs before each load, not at connect time: a name whose answer changes between the two can still land somewhere private, so render pages you trust. `data:`/`blob:`/`about:` are not checked, and a WebSocket handshake, which interception cannot stop, fails the whole render when its address is refused.",
      ],
    },
  },
})
