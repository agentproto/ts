/**
 * The list of requests, filterable by origin and then by category. The filter
 * is the app's to keep (`filter` + `onFilterChange`) or the list's own
 * (`defaultFilter`). A request whose origin is not verified is never hidden
 * by a filter, and the list says so.
 */

import { useId, useState } from "react"

import { filterApprovals, filterOptions, hasVerifiedOrigin, ORIGIN_UNVERIFIED } from "./filter.js"
import { fill, label, labelOfValue, type Labels } from "./labels.js"
import { SafeText } from "./parts.js"
import { ApprovalRequest, type ApprovalRequestProps } from "./request.js"
import { cleanText } from "./text.js"
import type { ApprovalFilter, ApprovalItem } from "./types.js"

export interface ApprovalListProps
  extends Pick<ApprovalRequestProps, "labels" | "locale" | "onDecide" | "denyReason" | "onRefresh" | "onOpen" | "extraActions"> {
  approvals: readonly ApprovalItem[]
  filter?: ApprovalFilter
  defaultFilter?: ApprovalFilter
  onFilterChange?: (filter: ApprovalFilter) => void
  /** Heading level of the list title; cards sit one level below. */
  headingLevel?: 1 | 2 | 3
}

function originText(key: string, labels: Labels | undefined): string {
  const i = key.indexOf(":")
  const type = i < 0 ? key : key.slice(0, i)
  const id = i < 0 ? "" : key.slice(i + 1)
  const kind = labelOfValue(labels, "source", type).text
  return id === "" ? kind : `${kind} · ${cleanText(id, 60)}`
}

export function ApprovalList({
  approvals,
  filter,
  defaultFilter,
  onFilterChange,
  headingLevel = 2,
  labels,
  ...request
}: ApprovalListProps) {
  const uid = useId()
  const [own, setOwn] = useState<ApprovalFilter>(defaultFilter ?? {})
  const current = filter ?? own
  const set = (next: ApprovalFilter) => {
    if (filter === undefined) setOwn(next)
    onFilterChange?.(next)
  }

  const options = filterOptions(approvals)
  const shown = filterApprovals(approvals, current)
  const onlyUnverified = current.origin === ORIGIN_UNVERIFIED
  // Under a verified filter the unverified requests stay on the list, and the list says so.
  const active = !onlyUnverified && ((current.origin ?? "") !== "" || (current.category ?? "") !== "")
  const kept = active ? shown.filter(a => !hasVerifiedOrigin(a)).length : 0
  const Title = `h${headingLevel}` as "h1" | "h2" | "h3"
  const cardLevel = Math.min(4, headingLevel + 1) as 2 | 3 | 4

  return (
    <section className="apui apui-list" data-slot="list" aria-labelledby={`${uid}-title`}>
      <Title id={`${uid}-title`} className="apui-title">
        {label(labels, "list.title")}
      </Title>

      <div className="apui-filters" role="group" aria-label={label(labels, "list.filters")}>
        <label htmlFor={`${uid}-origin`}>{label(labels, "list.origin")}</label>
        <select
          id={`${uid}-origin`}
          value={current.origin ?? ""}
          onChange={e => set({ ...current, origin: e.target.value === "" ? undefined : e.target.value })}
        >
          <option value="">{label(labels, "list.all")}</option>
          <option value={ORIGIN_UNVERIFIED}>{label(labels, "list.unverifiedOrigin")}</option>
          {/* A value the app set that the list has no option for (a bare type such as `app`, or an origin not in the list now) is still shown as the selection. */}
          {current.origin && current.origin !== ORIGIN_UNVERIFIED && !options.origins.includes(current.origin) ? (
            <option value={current.origin}>{originText(current.origin, labels)}</option>
          ) : null}
          {options.origins.map(key => (
            <option key={key} value={key}>
              {originText(key, labels)}
            </option>
          ))}
        </select>
        <label htmlFor={`${uid}-category`}>{label(labels, "list.category")}</label>
        <select
          id={`${uid}-category`}
          value={current.category ?? ""}
          onChange={e => set({ ...current, category: e.target.value === "" ? undefined : e.target.value })}
        >
          <option value="">{label(labels, "list.all")}</option>
          {current.category && !options.categories.includes(current.category) ? (
            <option value={current.category}>{labelOfValue(labels, "category", current.category).text}</option>
          ) : null}
          {options.categories.map(c => (
            <option key={c} value={c}>
              {labelOfValue(labels, "category", c).text}
            </option>
          ))}
        </select>
      </div>

      <p className="apui-status" role="status" data-slot="list-count">
        {fill(label(labels, "list.count"), { count: shown.length })}
        {kept > 0 ? ` · ${fill(label(labels, "list.keptVisible"), { count: kept })}` : ""}
      </p>

      {shown.length === 0 ? (
        <p className="apui-muted">{label(labels, "list.empty")}</p>
      ) : (
        <ul className="apui-items">
          {shown.map(item => (
            <li key={item.id}>
              <ApprovalRequest approval={item} variant="card" labels={labels} headingLevel={cardLevel} {...request} />
              {active && !hasVerifiedOrigin(item) ? (
                <p className="apui-note">
                  <SafeText value={label(labels, "origin.unverifiedNote")} max={200} labels={labels} />
                </p>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
