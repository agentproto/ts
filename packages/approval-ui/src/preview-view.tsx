/**
 * The details a requester wrote, in a region of their own, apart from the
 * facts the daemon states. Everything is text. A link is shown only when it is
 * an https address, with its host spelled out. What is left out is counted in
 * words, so nobody takes a partial view for the whole.
 */

import { useId } from "react"

import { fill, label, type Labels } from "./labels.js"
import { SafeText } from "./parts.js"
import { COMPACT, describePreview, FULL, type LeftOut, type PreviewModel } from "./preview-model.js"

export interface ApprovalPreviewProps {
  preview: unknown
  /** The record title: the summary is not repeated when it is the same. */
  title: string
  /** `compact` is the card with a page to go to; `full` shows everything within generous bounds. */
  mode?: "compact" | "full"
  labels?: Labels
}

const PARTS: ReadonlyArray<readonly [keyof LeftOut, "preview.left.sections" | "preview.left.cuts" | "preview.left.links" | "preview.left.files" | "preview.left.other" | "preview.left.malformed"]> = [
  ["sections", "preview.left.sections"],
  ["cuts", "preview.left.cuts"],
  ["links", "preview.left.links"],
  ["files", "preview.left.files"],
  ["other", "preview.left.other"],
  ["malformed", "preview.left.malformed"],
]

/** "sections: 2, links: 1": language-neutral, one entry per kind of thing left out. */
export function leftOutParts(left: LeftOut, labels?: Labels): string {
  return PARTS.filter(([k]) => left[k] > 0)
    .map(([k, key]) => `${label(labels, key)}: ${left[k]}`)
    .join(", ")
}

export function PreviewDetails({ model, mode, labels }: { model: PreviewModel; mode: "compact" | "full"; labels?: Labels }) {
  const id = useId()
  const nothing = !model.summary && model.sections.length === 0 && model.links.length === 0 && model.files.length === 0
  return (
    <section className="apui-details" data-slot="preview" data-mode={mode} aria-labelledby={`${id}-caption`}>
      <p id={`${id}-caption`} className="apui-caption">
        {label(labels, "preview.region")}
      </p>

      {model.summary ? (
        <p className="apui-summary">
          <SafeText value={model.summary.text} max={10_000} multiline={mode === "full"} labels={labels} />
          {model.summary.cut ? <span className="apui-muted"> {label(labels, "preview.shortened")}</span> : null}
        </p>
      ) : null}

      {model.sections.length > 0 ? (
        <dl className="apui-sections">
          {model.sections.map((s, i) => (
            <div className="apui-section" key={`${i}:${s.title}`}>
              {s.title !== "" ? (
                <dt>
                  <SafeText value={s.title} max={10_000} labels={labels} />
                  {s.titleCut ? <span className="apui-muted"> {label(labels, "preview.shortened")}</span> : null}
                </dt>
              ) : null}
              <dd>
                <SafeText value={s.text} max={10_000} multiline labels={labels} />
                {s.textCut ? <span className="apui-muted"> {label(labels, "preview.shortened")}</span> : null}
              </dd>
            </div>
          ))}
        </dl>
      ) : null}

      {model.links.length > 0 ? (
        <ul className="apui-links" aria-label={label(labels, "preview.links")}>
          {model.links.map((l, i) => (
            <li key={`${i}:${l.href}`}>
              <a href={l.href} target="_blank" rel="noopener noreferrer">
                {l.label || l.host}
                <span className="apui-muted"> ({l.host})</span>
                <span className="apui-visually-hidden"> {label(labels, "preview.opensNewTab")}</span>
              </a>
            </li>
          ))}
        </ul>
      ) : null}

      {model.files.length > 0 ? (
        <ul className="apui-files">
          {model.files.map(name => (
            <li key={name}>
              <SafeText value={name} max={120} labels={labels} />
            </li>
          ))}
        </ul>
      ) : null}

      {nothing && model.complete ? <p className="apui-muted">{label(labels, "preview.empty")}</p> : null}

      {!model.complete ? (
        <p className="apui-note" data-slot="left-out">
          {fill(label(labels, mode === "compact" ? "preview.leftOut" : "preview.leftOutPage"), {
            parts: leftOutParts(model.leftOut, labels),
          })}
        </p>
      ) : null}
    </section>
  )
}

export function ApprovalPreview({ preview, title, mode = "compact", labels }: ApprovalPreviewProps) {
  const model = describePreview(preview, title, mode === "compact" ? COMPACT : FULL)
  return <PreviewDetails model={model} mode={mode} labels={labels} />
}
