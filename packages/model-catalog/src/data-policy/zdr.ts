/**
 * The zero-data-retention layer: which hosting endpoint of which model the
 * router publishes as keeping nothing.
 *
 * This is the per-HOST half of the registry. A hand-written entry describes an
 * access (a route, an account or a key) and cites a page a person read; the
 * hosting provider behind a router is a different axis, chosen per call and
 * published only as a machine-readable list. `scripts/catalog-sync/sync-zdr.mjs`
 * turns that list into {@link ZDR_LAYER}; this module answers questions about it.
 *
 * Two rules make the answers safe to show:
 *
 *   - ABSENCE IS NOT RETENTION. Not being on the list means nobody attested
 *     zero, which is `unknown`, not a duration;
 *   - THE LIST GOES STALE. It moves weekly, so a lookup older than
 *     {@link ZDR_MAX_AGE_DAYS} answers `unknown` again rather than repeating a
 *     promise whose date has passed.
 */

import { tryParseModelRef } from "../route-identity/index.js"
import { daysBetween } from "./schema.js"
import { ZDR_FETCHED_AT, ZDR_HOSTS, ZDR_MODELS, ZDR_SOURCE_URL } from "./zdr.generated.js"

/** Days the committed list is trusted after the day it was read. */
export const ZDR_MAX_AGE_DAYS = 7

/** The generated table, as a readable object. */
export interface ZdrLayer {
  sourceUrl: string
  fetchedAt: string
  /** Hosting endpoint tag -> operator display name. */
  hosts: Readonly<Record<string, string>>
  /** Model id -> hosting endpoint tag -> `safety_retention`. */
  models: Readonly<Record<string, Readonly<Record<string, boolean>>>>
}

/** The committed layer. */
export const ZDR_LAYER: ZdrLayer = {
  sourceUrl: ZDR_SOURCE_URL,
  fetchedAt: ZDR_FETCHED_AT,
  hosts: ZDR_HOSTS,
  models: ZDR_MODELS,
}

/** One hosting endpoint of one model, as the list publishes it. */
export interface ZdrHostFact {
  /** The hosting endpoint's own id, and the key prices also use. */
  tag: string
  /** The operator behind it (`Amazon Bedrock`), as published. */
  operator: string
  /** The operator slug a policy names (`amazon-bedrock`, `modelrun`). */
  operatorSlug: string
  /**
   * True when the endpoint routes safety traffic to a copy it may retain, so a
   * zero-retention requirement does NOT accept it even though it is listed.
   */
  safetyRetention: boolean
}

/** A lookup, with the dates it must be read alongside. */
export interface ZdrLookup {
  sourceUrl: string
  fetchedAt: string
  expiresAt: string
  /** False once `expiresAt` has passed: every fact below is then unknown. */
  fresh: boolean
  /** The endpoints the list carries for this model; empty when it carries none. */
  hosts: readonly ZdrHostFact[]
}

/** `2027-01-01` + n days, in the registry's own date form. */
function addDays(day: string, days: number): string {
  const parsed = Date.parse(`${day}T00:00:00Z`)
  if (Number.isNaN(parsed)) return day
  return new Date(parsed + days * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
}

/** The day the committed layer stops being trusted. */
export function zdrExpiresAt(layer: ZdrLayer = ZDR_LAYER): string {
  return addDays(layer.fetchedAt, ZDR_MAX_AGE_DAYS)
}

/** Whether the layer may still be quoted on `today`. */
export function isZdrLayerFresh(layer: ZdrLayer = ZDR_LAYER, today?: string): boolean {
  const day = today ?? new Date().toISOString().slice(0, 10)
  const distance = daysBetween(day, zdrExpiresAt(layer))
  return Number.isNaN(distance) ? false : distance >= 0
}

/**
 * The operator slug a tag stands for. Tags fold quantization, variant and region
 * into one id (`doubleword/fp8/us`, `google-vertex/global`), so the operator is
 * the segment before the first `/`; a tag without one (`modelrun`) is already
 * an operator id.
 */
export function operatorSlugOf(tag: string, operator: string): string {
  const head = tag.includes("/") ? tag.slice(0, tag.indexOf("/")) : tag
  return (head === "" ? operator : head).toLowerCase().replace(/\s+/g, "-")
}

/** Reduce a catalog model id to the bare `vendor/product` the list is keyed by. */
function zdrModelId(model: string): string {
  const ref = tryParseModelRef(model)
  return ref ? `${ref.vendor}/${ref.product}` : model.trim()
}

/**
 * The hosting endpoints the list carries for a model.
 *
 * `hosts` is empty when the list has no row for the model, AND when the layer is
 * stale — callers must read `fresh` before concluding anything from emptiness.
 */
export function zdrHostsForModel(
  model: string,
  opts: { layer?: ZdrLayer; today?: string } = {},
): ZdrLookup {
  const layer = opts.layer ?? ZDR_LAYER
  const fresh = isZdrLayerFresh(layer, opts.today)
  const rows = layer.models[zdrModelId(model)] ?? {}

  const hosts: ZdrHostFact[] = []
  for (const [tag, safetyRetention] of Object.entries(rows)) {
    const operator = layer.hosts[tag] ?? tag
    hosts.push({ tag, operator, operatorSlug: operatorSlugOf(tag, operator), safetyRetention })
  }
  hosts.sort((a, b) => a.tag.localeCompare(b.tag))

  return {
    sourceUrl: layer.sourceUrl,
    fetchedAt: layer.fetchedAt,
    expiresAt: zdrExpiresAt(layer),
    fresh,
    hosts,
  }
}

/**
 * Every tag the list carries for one operator on one model. A requirement on an
 * operator is met only when ALL of them are clean, so the caller gets the list
 * rather than a single flag — one safety-retention tag fails the operator.
 */
export function zdrTagsForOperator(
  model: string,
  operator: string,
  opts: { layer?: ZdrLayer; today?: string } = {},
): readonly ZdrHostFact[] {
  const wanted = operator.toLowerCase().replace(/\s+/g, "-")
  return zdrHostsForModel(model, opts).hosts.filter((host) => host.operatorSlug === wanted)
}
