/**
 * The preview of a request: the summary, and on the full page its sections,
 * links and file names. Everything is text. A link is shown only when it is an
 * https address, with its host spelled out so a label cannot pass for another site.
 */

import { label, type Labels } from "./labels.js"
import { SafeText } from "./parts.js"
import { readPreview } from "./preview.js"
import { cleanText, safeHttpsUrl } from "./text.js"

const SUMMARY_COMPACT = 280
const SUMMARY_FULL = 1200
const SECTION_TITLE = 120
const SECTION_TEXT = 4000

export interface ApprovalPreviewProps {
  preview: unknown
  /** The summary when the preview has none (the record title). */
  fallbackSummary: string
  /** `compact` is the card's two lines; `full` is the reading page. */
  mode?: "compact" | "full"
  labels?: Labels
}

export function ApprovalPreview({ preview, fallbackSummary, mode = "compact", labels }: ApprovalPreviewProps) {
  const content = readPreview(preview, fallbackSummary)
  const full = mode === "full"
  const empty = content.summary.trim() === "" && content.sections.length === 0
  return (
    <div className="apui-preview" data-slot="preview" data-mode={mode}>
      {empty ? (
        <p className="apui-muted">{label(labels, "preview.empty")}</p>
      ) : content.summary.trim() !== "" ? (
        <p className="apui-summary">
          <SafeText value={content.summary} max={full ? SUMMARY_FULL : SUMMARY_COMPACT} multiline={full} />
        </p>
      ) : null}

      {full && content.sections.length > 0 ? (
        <dl className="apui-sections">
          {content.sections.map((s, i) => (
            <div className="apui-section" key={`${i}:${s.title}`}>
              <dt>
                <SafeText value={s.title} max={SECTION_TITLE} />
              </dt>
              <dd>
                <SafeText value={s.text} max={SECTION_TEXT} multiline />
              </dd>
            </div>
          ))}
        </dl>
      ) : null}

      {full && content.links.length > 0 ? (
        <ul className="apui-links" aria-label={label(labels, "preview.links")}>
          {content.links.map((l, i) => {
            const url = safeHttpsUrl(l.url)
            if (!url) return null
            return (
              <li key={`${i}:${l.url}`}>
                <a href={url.href} target="_blank" rel="noopener noreferrer">
                  {cleanText(l.label, SECTION_TITLE) || url.hostname}
                  <span className="apui-muted"> ({url.hostname})</span>
                  <span className="apui-visually-hidden"> {label(labels, "preview.opensNewTab")}</span>
                </a>
              </li>
            )
          })}
        </ul>
      ) : null}

      {full && content.attachments.length > 0 ? (
        <ul className="apui-files">
          {content.attachments.map(name => (
            <li key={name}>
              <SafeText value={name} max={120} />
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  )
}
