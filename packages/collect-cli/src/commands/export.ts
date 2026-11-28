import { open as openFile, realpath, rm } from "node:fs/promises"
import { basename, dirname, join, resolve, sep } from "node:path"
import { Readable, Writable } from "node:stream"
import { pipeline } from "node:stream/promises"
import type { CollectItem } from "@agentproto/collect"
import { type ExitCode, type Io, UsageError, err, outJson } from "../io"
import { parse, positional } from "../args"
import { storePathOf } from "../load"
import { open } from "./shared"

/** CSV columns. Structured fields are JSON text in their cell, so nothing is lost. */
export const CSV_COLUMNS = [
  "id", "source", "sourceInstance", "kind", "url", "canonicalUrl", "contentId", "contentGroupId", "title", "text",
  "textTruncated", "language", "wordCount", "format", "authorRef", "submitterRef", "publishedAt", "postedAt", "firstSeenAt",
  "hasMedia", "query", "runId", "subjects", "tags", "links", "outboundLinks", "parts", "rawRefs", "ext",
] as const

function cell(value: unknown): string {
  if (value === undefined || value === null) return ""
  const text = typeof value === "object" ? JSON.stringify(value) : String(value)
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

export function csvRow(item: CollectItem): string {
  const r = item as Record<string, unknown>
  return CSV_COLUMNS.map((c) => cell(r[c])).join(",")
}

/** The real path an output file would have: its directory must exist; the file itself is created exclusively later. */
async function outputPath(io: Io, out: string, storePath: string): Promise<string> {
  const wanted = resolve(io.cwd, out)
  let dir: string
  try {
    dir = await realpath(dirname(wanted))
  } catch {
    throw new UsageError(`--out ${out}: the directory does not exist`)
  }
  const real = join(dir, basename(wanted))
  const store = await realpath(storePath)
  if (real === store || real.startsWith(store + sep)) throw new UsageError(`--out ${out} is inside the store directory; choose a path outside it`)
  return real
}

export async function runExport(argv: string[], io: Io): Promise<ExitCode> {
  const { values, positionals } = parse(argv, {
    store: { type: "string" },
    format: { type: "string" },
    source: { type: "string" },
    out: { type: "string" },
    view: { type: "string" },
  })
  positional(positionals, "none", 0)
  if (values.view !== undefined) {
    if (values.view === "flat") {
      err(io, "collect: --view flat is not available yet")
      return 2
    }
    throw new UsageError(`unknown view "${values.view}"`)
  }
  if (values.json && !values.out) throw new UsageError("export --json needs --out <file>: without it, items stream to stdout as JSONL")
  const format = values.format ?? "jsonl"
  if (format !== "jsonl" && format !== "csv") throw new UsageError(`--format must be jsonl or csv, got "${format}"`)
  const storePath = storePathOf(io, values.store)
  const store = await open(storePath)

  // The output file is created exclusively: an existing file is never overwritten.
  let file: Awaited<ReturnType<typeof openFile>> | undefined
  let outPath: string | undefined
  if (values.out) {
    outPath = await outputPath(io, values.out, storePath)
    try {
      file = await openFile(outPath, "wx")
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") throw new UsageError(`--out ${values.out} already exists; it is never overwritten`)
      throw e
    }
  }

  let count = 0
  const items = store.items(values.source)
  async function* lines(): AsyncGenerator<string> {
    if (format === "csv") yield `${CSV_COLUMNS.join(",")}\n`
    for await (const item of items) {
      count++
      yield `${format === "csv" ? csvRow(item) : JSON.stringify(item)}\n`
    }
  }
  const sink: Writable = file
    ? file.createWriteStream()
    : new Writable({
        write(chunk: Buffer, _enc, cb) {
          try {
            const ok = io.stdout.write(chunk.toString("utf8"))
            if (ok === false && io.stdout.once) io.stdout.once("drain", () => cb())
            else cb()
          } catch (e) {
            cb(e as Error)
          }
        },
      })
  try {
    await pipeline(Readable.from(lines()), sink)
  } catch (e) {
    // What we created is ours to remove: a half-written export is worse than none.
    if (outPath) await rm(outPath, { force: true })
    throw e
  }
  const skipped = items.skipped
  if (skipped > 0) err(io, `warning: ${skipped} unreadable line(s) skipped; the export is incomplete`)
  if (outPath && values.json) outJson(io, { out: outPath, format, items: count, skipped })
  else if (outPath) err(io, `${count} item(s) written to ${values.out}`)
  return skipped > 0 ? 1 : 0
}
