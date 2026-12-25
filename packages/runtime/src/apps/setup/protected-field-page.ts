/**
 * The page the daemon serves for a secret setup step, and the result page the
 * submit answers with. Drawn with the `@agentproto/app-shell` tokens and
 * component styles; the only CSS added here uses `var(--…)` and no literal
 * colour.
 *
 * The page carries no script. The result page carries one, only to tell the
 * frame around it whether the step is done (never the value).
 *
 * Every string from a manifest (title, description, guide, prompt) is escaped
 * and rendered as text: a guide is plain text, never markup or a link.
 */

import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { escapeHtml } from "@agentproto/app-shell"

let shellCss: string | undefined

/** Tokens and component styles of the shell, read once from the installed package. */
function appShellCss(): string {
  if (shellCss === undefined) {
    const require = createRequire(import.meta.url)
    shellCss = ["@agentproto/app-shell/tokens.css", "@agentproto/app-shell/components.css"]
      .map(id => readFileSync(require.resolve(id), "utf8"))
      .join("\n")
  }
  return shellCss
}

export const PAGE_CSS = `
.pf{max-width:480px;margin:0 auto;padding:var(--space-6) var(--space-4)}
.pf h1{font-family:var(--font-heading-family);font-size:var(--text-lg);letter-spacing:var(--tracking-heading);line-height:var(--leading-tight);margin:0 0 var(--space-2)}
.pf p{margin:0 0 var(--space-4);color:var(--color-ink-muted)}
.pf ol{margin:0 0 var(--space-5);padding-left:var(--space-6);display:grid;gap:var(--space-2)}
.pf label{display:block;font-size:var(--text-sm);font-weight:var(--weight-medium);margin-bottom:var(--space-2)}
.pf input[type=password]{width:100%;font-family:var(--font-mono-family);min-height:44px}
.pf .btn{margin-top:var(--space-4);min-height:44px;width:100%}
.pf .note{margin-top:var(--space-4);font-size:var(--text-sm)}
.pf .err{color:var(--color-error);background:var(--color-error-soft);border-radius:var(--rounded-md);padding:var(--space-2) var(--space-3)}
.pf .ok{color:var(--color-success);background:var(--color-success-soft);border-radius:var(--rounded-md);padding:var(--space-2) var(--space-3)}
`

function shell(title: string, nonce: string, body: string, script = ""): string {
  return (
    `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<meta name="referrer" content="no-referrer"><title>${escapeHtml(title)}</title>` +
    `<style nonce="${nonce}">${appShellCss()}${PAGE_CSS}</style></head>` +
    `<body><main class="pf card">${body}</main>${script}</body></html>`
  )
}

export interface ProtectedFieldView {
  title: string
  description?: string
  guide?: readonly string[]
  prompt: string
  /** Where the form posts. */
  action: string
  token: string
  nonce: string
  /** A fixed message from the host about the previous attempt, never an echo of the value. */
  error?: string
}

export function renderProtectedFieldPage(v: ProtectedFieldView): string {
  const guide =
    v.guide && v.guide.length > 0 ? `<ol>${v.guide.map(g => `<li>${escapeHtml(g)}</li>`).join("")}</ol>` : ""
  const body =
    `<h1>${escapeHtml(v.title)}</h1>` +
    (v.description ? `<p>${escapeHtml(v.description)}</p>` : "") +
    guide +
    (v.error ? `<p class="err" role="alert">${escapeHtml(v.error)}</p>` : "") +
    `<form method="post" action="${escapeHtml(v.action)}" autocomplete="off">` +
    `<input type="hidden" name="token" value="${escapeHtml(v.token)}">` +
    `<label for="secret">${escapeHtml(v.prompt)}</label>` +
    `<input id="secret" name="value" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" required maxlength="512">` +
    `<button class="btn primary" type="submit">Save</button></form>` +
    `<p class="note">The value is stored on this machine and is not shown again.</p>`
  return shell(v.title, v.nonce, body)
}

export interface ProtectedFieldResult {
  title: string
  stepId: string
  done: boolean
  message: string
  nonce: string
}

/**
 * The only thing the page tells the frame around it: `{ done: boolean }` for
 * this step. `postMessage` to `*` is deliberate: the payload holds no secret
 * and the parent's origin is not knowable from an opaque-origin frame.
 */
export function renderProtectedFieldResult(r: ProtectedFieldResult): string {
  const msg = JSON.stringify({ type: "agentproto:setup-field", stepId: r.stepId, done: r.done }).replace(/</g, "\\u003c")
  const script = `<script nonce="${r.nonce}">if(window.parent!==window)window.parent.postMessage(${msg},"*")</script>`
  const body =
    `<h1>${escapeHtml(r.title)}</h1><p class="${r.done ? "ok" : "err"}" role="status">${escapeHtml(r.message)}</p>`
  return shell(r.title, r.nonce, body, script)
}
