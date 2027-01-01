/**
 * What `page_render` asks its engine to do, and the engine's shape.
 *
 * The engine is a value, not a hard dependency: the tool passes a
 * {@link RenderJob} to whatever {@link RenderEngine} it was given, so tests
 * drive the whole tool (path and address policy, queue, timeout, temp profile,
 * move into the working directory) with a fake that only writes bytes. The
 * daemon's own engine (`chrome-render.ts`) runs `chrome-headless-shell`.
 */
import { readFile } from "node:fs/promises"
import { RenderError } from "./errors.js"

export type RenderFormat = "png" | "pdf"

/** Where the page comes from: a checked absolute path, or a checked URL. */
export type RenderSource =
  | { kind: "file"; path: string }
  | { kind: "url"; url: string }

export interface RenderJob {
  source: RenderSource
  format: RenderFormat
  /** Viewport width in CSS pixels (PNG; PDF uses the paper size). */
  width: number
  /** Viewport height in CSS pixels (PNG; PDF uses the paper size). */
  height: number
  /** PNG only: capture the whole document, not the viewport. */
  fullPage: boolean
  /** PDF only. */
  landscape: boolean
  /** PDF only: print background graphics. */
  printBackground: boolean
  /** Where the engine writes the rendered bytes. Inside the job's work dir. */
  outputPath: string
  /** Throwaway Chrome profile the engine owns; its caller deletes the work dir. */
  profileDir: string
  /** hostname → address the caller already cleared, pinned for this launch. */
  hostPins: Readonly<Record<string, string>>
  /** Aborted when the job's timeout expires: the engine must stop and clean up. */
  signal: AbortSignal
}

export interface RenderResult {
  /** Pixel size of a PNG. For a PDF, the CSS viewport the page laid out in. */
  width: number
  height: number
}

export type RenderEngine = (job: RenderJob) => Promise<RenderResult>

/** A PNG's width and height, read from its IHDR chunk (never from the request). */
export function pngSize(bytes: Buffer): { width: number; height: number } {
  // 8-byte signature, then IHDR: length(4) type(4) width(4) height(4).
  if (bytes.length < 24 || bytes.readUInt32BE(0) !== 0x89504e47 || bytes.readUInt32BE(4) !== 0x0d0a1a0a) {
    throw new RenderError("render:failed", "the engine wrote a file that is not a PNG")
  }
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) }
}

/** The rendered file's pixel size, or the viewport for a format that has none. */
export async function measureRender(
  outputPath: string,
  job: Pick<RenderJob, "format" | "width" | "height">,
): Promise<RenderResult> {
  if (job.format !== "png") return { width: job.width, height: job.height }
  return pngSize(await readFile(outputPath))
}
