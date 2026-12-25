/**
 * DistillRunner — turn one raw source into refined AIP-10 entries.
 *
 * Reads nothing itself beyond what it's handed; writes each distilled item
 * as `entries/<kind-plural>/<year>/<slug>.md` (layout: "dated", default) or
 * `entries/<kind-plural>/<slug>.md` (layout: "flat") with `sources: [<sourceId>]`
 * (the provenance edge) and inherited `access`. Pure: consumes FsPort +
 * ClockPort + an injected DistillPort. The filesystem refs are the graph.
 */

import { writeFrontMatter } from "@agentproto/manifest/front-matter"
import type { FsPort } from "../ports/fs.port.js"
import type { ClockPort } from "../ports/clock.port.js"
import { slugify, uniqueSlug } from "../util/slug.js"
import type { DistillPort, DistilledItem, RefinedKind } from "./types.js"

/** Entry slugs must start with a letter; cap at 80 and fall back to "entry". */
const ENTRY_SLUG_OPTS = { leadingLetter: true, fallback: "entry", maxLen: 80 } as const

const KIND_DIR: Record<RefinedKind, string> = {
  principle: "principles",
  pattern: "patterns",
  critique: "critiques",
  summary: "summaries",
  example: "examples",
}

export interface DistillSource {
  /** The raw source's AIP-10 id (becomes the `sources:` provenance ref). */
  readonly id: string
  readonly title: string
  readonly body: string
  readonly tags?: readonly string[]
  /** Access scope inherited by every entry distilled from this source. */
  readonly access?: string
  readonly domain?: string
  /**
   * Lens instruction threaded to the distiller (what to extract under the
   * lens's aspect). See {@link Lens}.
   */
  readonly instruction?: string
  /** Lens kind restriction — the distiller may emit only these kinds. */
  readonly kinds?: readonly RefinedKind[]
  /**
   * Lens aspect — stamped on every produced entry as the faceted tag
   * `aspect:<aspect>` (preserved verbatim past the topic-tag sanitizer, since
   * `aspect:` is an AIP-10 facet, not a plain tag).
   */
  readonly aspect?: string
}

export interface DistillRunReport {
  readonly sourceId: string
  readonly entryPaths: readonly string[]
  readonly skipped: readonly string[] // slugs skipped (already exist)
}

/** Where distilled entries land under `entries/<kind>/`. */
export type EntryLayout = "dated" | "flat"

export interface DistillRunnerOptions {
  readonly fs: FsPort
  readonly clock: ClockPort
  readonly distiller: DistillPort
  /**
   * Entry path layout. "dated" (default) → `entries/<kind>/<year>/<slug>.md`
   * (scales to large corpora over time); "flat" → `entries/<kind>/<slug>.md`.
   */
  readonly layout?: EntryLayout
}

export class DistillRunner {
  constructor(private readonly opts: DistillRunnerOptions) {}

  async run(source: DistillSource): Promise<DistillRunReport> {
    const items = await this.opts.distiller.distill({
      title: source.title,
      body: source.body,
      ...(source.tags ? { tags: source.tags } : {}),
      ...(source.kinds ? { kinds: source.kinds } : {}),
      ...(source.instruction ? { instruction: source.instruction } : {}),
    })

    const year = this.opts.clock.now().getUTCFullYear()
    const flat = this.opts.layout === "flat"
    const seen = new Set<string>()
    const entryPaths: string[] = []
    const skipped: string[] = []

    for (const item of items) {
      if (!item.title.trim() || !item.body.trim()) continue
      const slug = uniqueSlug(slugify(item.title, ENTRY_SLUG_OPTS), seen, 80)
      const dir = KIND_DIR[item.kind]
      const path = flat
        ? `entries/${dir}/${slug}.md`
        : `entries/${dir}/${year}/${slug}.md`

      if (await this.opts.fs.exists(path)) {
        skipped.push(slug)
        continue
      }
      await this.opts.fs.writeFile(path, serializeEntry(item, slug, source, this.opts.clock))
      entryPaths.push(path)
    }
    return { sourceId: source.id, entryPaths, skipped }
  }
}

// ── Helpers ─────────────────────────────────────────────────────────

function serializeEntry(
  item: DistilledItem,
  slug: string,
  source: DistillSource,
  clock: ClockPort
): string {
  const now = clock.now().toISOString()
  const fm: Record<string, unknown> = {
    schema: "knowledge.entry/v1",
    slug,
    kind: item.kind,
    title: item.title,
    updated_at: now,
    sources: [source.id], // ← derivedFrom / provenance edge
    confidence: typeof item.confidence === "number" ? item.confidence : 0.7,
    tags: withAspect(dedupeTags(item.tags, source.tags), source.aspect),
    metadata: {
      corpus: {
        status: "active",
        ...(source.domain ? { domain: source.domain } : {}),
        // access inherited from the source — propagates up the chain so a
        // refined insight is never more visible than its evidence.
        ...(source.access ? { access: source.access } : {}),
        promotionMode: "auto-distill",
        promotedAt: now,
      },
    },
  }
  const body = item.body.trim()
  return writeFrontMatter(body.startsWith("\n") ? body : "\n" + body, fm)
}

/**
 * Prepend a lens's `aspect:<value>` facet tag, kept verbatim past the topic
 * sanitizer (only the value is sanitized — the `aspect:` facet prefix and its
 * `:` are AIP-10 structure, not a plain tag). No-op without an aspect.
 */
function withAspect(
  tags: readonly string[],
  aspect: string | undefined
): string[] {
  if (!aspect) return [...tags]
  const value = sanitizeTag(aspect)
  if (!value) return [...tags]
  const facet = `aspect:${value}`
  return tags.includes(facet) ? [...tags] : [facet, ...tags]
}

function dedupeTags(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined
): string[] {
  const out = new Set<string>()
  for (const raw of [...(a ?? []), ...(b ?? [])]) {
    const t = sanitizeTag(raw)
    if (t) out.add(t)
  }
  return [...out]
}

/** AIP-10 tag pattern is ^[a-z][a-z0-9-]*$ — lowercase, strip accents,
 *  kebab-ize, drop anything that can't start with a letter. */
function sanitizeTag(raw: string): string | null {
  const t = raw
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-")
  return /^[a-z][a-z0-9-]*$/.test(t) ? t : null
}

