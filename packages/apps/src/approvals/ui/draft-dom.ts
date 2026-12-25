/** The page's real DOM seen as the `Doc` the draft view paints on. Text and attributes only: there is no way through here to write markup. */
import type { Doc, El } from "./draft-view.js"

/** `host` is the element the view paints into; it is returned wrapped, with the document. */
export function realDoc(document: Document, host: HTMLElement): { doc: Doc; host: El } {
  const real = new WeakMap<El, HTMLElement>()
  const wrap = (el: HTMLElement): El => {
    const w: El = {
      get textContent() { return el.textContent },
      set textContent(v: string | null) { el.textContent = v },
      get className() { return el.className },
      set className(v: string) { el.className = v },
      get disabled() { return (el as HTMLButtonElement).disabled },
      set disabled(v: boolean | undefined) { (el as HTMLButtonElement).disabled = v === true },
      append: (...n) => el.append(...n.map(x => (typeof x === "string" ? x : real.get(x)!))),
      replaceChildren: (...n) => el.replaceChildren(...n.map(x => (typeof x === "string" ? x : real.get(x)!))),
      setAttribute: (k, v) => el.setAttribute(k, v),
      addEventListener: (t, l) => el.addEventListener(t, l),
    }
    real.set(w, el)
    return w
  }
  return { doc: { createElement: tag => wrap(document.createElement(tag)) }, host: wrap(host) }
}
