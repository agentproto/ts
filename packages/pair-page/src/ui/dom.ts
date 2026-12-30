/**
 * A few DOM helpers for the pair pages: no framework, no inline styles or
 * `innerHTML` (the page runs under `style-src 'self'` / `script-src 'self'`).
 * Every view is rebuilt and swapped in whole; the pages are small.
 */

import { currentDeviceKind } from "../lib/device"
import type { Lang } from "../lib/lang"
import { pairingSteps, type OtherWaysLink } from "../lib/status-text"

export type Child = Node | string | null | undefined | false

interface Props {
  class?: string
  href?: string
  type?: string
  disabled?: boolean
  onClick?: () => void
}

export function h(tag: string, props: Props = {}, ...children: Child[]): HTMLElement {
  const el = document.createElement(tag)
  if (props.class) el.className = props.class
  if (props.href !== undefined) el.setAttribute("href", props.href)
  if (props.type !== undefined) el.setAttribute("type", props.type)
  if (props.disabled) el.setAttribute("disabled", "")
  if (props.onClick) el.addEventListener("click", props.onClick)
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue
    el.append(typeof child === "string" ? document.createTextNode(child) : child)
  }
  return el
}

export function render(root: HTMLElement, view: Node): void {
  root.replaceChildren(view)
}

export type Tone = "neutral" | "ok" | "warn" | "danger"

let previewBanner: string | null = null

/** Label every view on a preview host (set once at boot by src/main.ts). */
export function setPreviewBanner(text: string | null): void {
  previewBanner = text
}

export function shell(opts: { eyebrow?: string | null; title: string; tone?: Tone }, ...children: Child[]): HTMLElement {
  return h(
    "div",
    { class: "page" },
    previewBanner ? h("p", { class: "preview-banner" }, previewBanner) : null,
    h(
      "section",
      { class: "card" },
      opts.eyebrow
        ? h("div", { class: "eyebrow" }, h("span", { class: `dot dot-${opts.tone ?? "neutral"}` }), opts.eyebrow)
        : null,
      h("h1", {}, opts.title),
      h("div", { class: "body" }, ...children),
    ),
  )
}

export function p(...children: Child[]): HTMLElement {
  return h("p", {}, ...children)
}

export function code(text: string): HTMLElement {
  return h("code", {}, text)
}

/** A fingerprint in groups of 4 (easier to compare with the terminal). The
 *  gaps are CSS margins, so copying it yields the raw hex. */
export function fingerprint(value: string): HTMLElement {
  const groups = value.match(/.{1,4}/g) ?? [value]
  return h("code", { class: "fingerprint" }, ...groups.map(g => h("span", {}, g)))
}

export function button(
  label: string,
  onClick: () => void,
  opts: { variant?: "primary" | "secondary" | "danger"; disabled?: boolean } = {},
): HTMLElement {
  return h(
    "button",
    { type: "button", class: `btn btn-${opts.variant ?? "primary"}`, onClick, disabled: opts.disabled },
    label,
  )
}

export function linkButton(label: string, href: string): HTMLElement {
  return h("a", { class: "btn btn-primary", href }, label)
}

export function row(...children: Child[]): HTMLElement {
  return h("div", { class: "row" }, ...children)
}

export function command(text: string): HTMLElement {
  return h("code", { class: "command" }, h("span", { class: "prompt" }, "$ "), text)
}

/** A real ordered list, for the numbered pairing steps. */
export function orderedSteps(steps: readonly string[]): HTMLElement {
  return h("ol", { class: "steps" }, ...steps.map(step => h("li", {}, step)))
}

/** Where to pair: the simple numbered steps, shown on the /pair page
 *  whenever there is nothing (usable) to open. */
export function howToPair(lang: Lang = "en"): HTMLElement[] {
  return [orderedSteps(pairingSteps(lang, currentDeviceKind()))]
}

export function errorText(message: string): HTMLElement {
  return h("p", { class: "error-text" }, message)
}

/** A link that opens in a new tab: the last resort for leaving a webview. */
export function externalLink(label: string, href: string): HTMLElement {
  const a = h("a", { class: "btn btn-primary", href }, label)
  a.setAttribute("target", "_blank")
  a.setAttribute("rel", "noopener noreferrer")
  return a
}

/** A small quiet link under the main button (e.g. the public pairing docs). */
export function quietLink(link: OtherWaysLink): HTMLElement {
  const a = h("a", { class: "quiet-link", href: link.href }, link.label)
  a.setAttribute("target", link.target)
  a.setAttribute("rel", link.rel)
  return a
}
