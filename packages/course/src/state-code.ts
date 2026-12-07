import { z } from "zod"
import { canonicalJson, checkJsonSchema, deepEqual, getPointer, validateJsonSchema } from "./json.js"
import { Slug, type Assertion, type Ref } from "./schema.js"

/** Step code format `CSC1.<base64url(canonical JSON)>.<crc32 hex>` (a typo check, not proof of authenticity). */

export const STATE_CODE_PREFIX = "CSC"
export const SUPPORTED_CODE_VERSION = 1
export const MAX_CODE_LENGTH = 4096

export const CodePayload = z.strictObject({
  v: z.literal(1),
  c: Slug,
  /** `<block id>@<block version>` */
  b: z.string().regex(/^[^@\s]+@\S+$/),
  s: Slug,
  k: z.enum(["state", "file"]),
  n: z.string().regex(/^[0-9a-f]{16}$/),
  t: z.number().int(),
  d: z.record(z.string(), z.unknown()),
})
export type CodePayload = z.infer<typeof CodePayload>

let crcTable: Uint32Array | undefined
export function crc32(bytes: Uint8Array): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256)
    for (let n = 0; n < 256; n++) {
      let c = n
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
      crcTable[n] = c >>> 0
    }
  }
  let crc = 0xffffffff
  for (const b of bytes) crc = crcTable[(crc ^ b) & 0xff]! ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}
const crcHex = (bytes: Uint8Array) => crc32(bytes).toString(16).padStart(8, "0")

export function encodeStateCode(payload: CodePayload): string {
  const bytes = Buffer.from(canonicalJson(payload), "utf8")
  return `${STATE_CODE_PREFIX}${SUPPORTED_CODE_VERSION}.${bytes.toString("base64url")}.${crcHex(bytes)}`
}

export type CodeFailure =
  | "too_long"
  | "bad_prefix"
  | "unsupported_version"
  | "bad_segments"
  | "bad_crc"
  | "bad_payload"
  | "wrong_course"
  | "step_not_accepted"
  | "unknown_block"
  | "schema_mismatch"

export type DecodeResult = { ok: true; payload: CodePayload; code: string } | { ok: false; failure: CodeFailure }

/** Checks 1 to 4 of the fixed verification order: normalisation, prefix and version, segments and CRC, payload shape. */
export function decodeStateCode(raw: string): DecodeResult {
  const code = raw.replace(/\s+/g, "")
  if (code.length > MAX_CODE_LENGTH) return { ok: false, failure: "too_long" }
  const parts = code.split(".")
  const head = /^CSC(\d+)$/.exec(parts[0] ?? "")
  if (!head) return { ok: false, failure: "bad_prefix" }
  if (Number(head[1]) > SUPPORTED_CODE_VERSION) return { ok: false, failure: "unsupported_version" }
  if (parts.length !== 3) return { ok: false, failure: "bad_segments" }
  const [, body, crc] = parts as [string, string, string]
  if (!/^[A-Za-z0-9_-]+$/.test(body) || !/^[0-9a-f]{8}$/.test(crc)) return { ok: false, failure: "bad_segments" }
  const bytes = Buffer.from(body, "base64url")
  if (crcHex(bytes) !== crc) return { ok: false, failure: "bad_crc" }
  let json: unknown
  try {
    json = JSON.parse(bytes.toString("utf8"))
  } catch {
    return { ok: false, failure: "bad_payload" }
  }
  const shaped = CodePayload.safeParse(json)
  return shaped.success ? { ok: true, payload: shaped.data, code } : { ok: false, failure: "bad_payload" }
}

/** A block that emits step codes, with its JSON Schema already loaded. */
export interface EmittingBlock {
  id: string
  kind: "state" | "file"
  schema: unknown
}

export interface VerifyContext {
  courseId: string
  /** Steps whose codes this slot accepts (default: the current step only). */
  acceptedSteps: string[]
  blocks: EmittingBlock[]
}

/** Checks 5 to 7: course, step, block schema. */
export function verifyStateCode(raw: string, ctx: VerifyContext): DecodeResult {
  const decoded = decodeStateCode(raw)
  if (!decoded.ok) return decoded
  const p = decoded.payload
  if (p.c !== ctx.courseId) return { ok: false, failure: "wrong_course" }
  if (!ctx.acceptedSteps.includes(p.s)) return { ok: false, failure: "step_not_accepted" }
  const block = ctx.blocks.find((b) => b.id === p.b.slice(0, p.b.lastIndexOf("@")) && b.kind === p.k)
  if (!block) return { ok: false, failure: "unknown_block" }
  if (checkJsonSchema(block.schema).length > 0 || validateJsonSchema(block.schema, p.d).length > 0) return { ok: false, failure: "schema_mismatch" }
  return decoded
}

// ── assertions ──────────────────────────────────────────────────────────────

export interface AssertionContext {
  resolveRef(ref: Ref): unknown
  /** The `d` of a code accepted earlier for another step. */
  priorCode(step: string, codeId: string): Record<string, unknown> | undefined
}

const asNumber = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined)
const lengthOf = (v: unknown): number | undefined => (Array.isArray(v) || typeof v === "string" ? v.length : undefined)

/** Evaluates one assertion against a code's `d`. Returns `null` when it holds, else a short author-side reason. */
export function evaluateAssertion(a: Assertion, d: Record<string, unknown>, ctx: AssertionContext): string | null {
  const here = getPointer(d, a.path)
  if (a.op === "exists") return here.found ? null : `${a.path}: missing`
  if (a.op === "absent") return here.found ? `${a.path}: present` : null
  if (!here.found) return `${a.path}: missing`
  const actual = here.value

  let reference: unknown = a.value
  let usesPrior = false
  if (a.ref) {
    if ("prior" in a.ref) {
      usesPrior = true
      const prior = ctx.priorCode(a.ref.prior.step, a.ref.prior.code_id)
      const got = prior ? getPointer(prior, a.ref.prior.pointer) : { found: false as const }
      if (!got.found) return `${a.path}: prior code value missing`
      reference = got.value
    } else {
      reference = ctx.resolveRef(a.ref)
    }
  }

  const fail = (why: string) => `${a.path}: ${why}`
  switch (a.op) {
    case "eq":
      return deepEqual(actual, reference) ? null : fail("not equal")
    case "approx": {
      const x = asNumber(actual)
      const e = asNumber(reference)
      if (x === undefined || e === undefined) return fail("not a number")
      const tol = a.tolerance ?? 0
      const limit = (a.tolerance_mode ?? "abs") === "rel" ? tol * Math.abs(e) : tol
      return Math.abs(x - e) <= limit ? null : fail("outside tolerance")
    }
    case "in":
      return Array.isArray(reference) && reference.some((r) => deepEqual(r, actual)) ? null : fail("not in the list")
    case "not_in":
      return Array.isArray(reference) && !reference.some((r) => deepEqual(r, actual)) ? null : fail("in the list")
    case "contains":
    case "not_contains": {
      const has = Array.isArray(actual)
        ? actual.some((x) => deepEqual(x, reference))
        : typeof actual === "string" && typeof reference === "string"
          ? actual.includes(reference)
          : false
      return has === (a.op === "contains") ? null : fail(a.op === "contains" ? "does not contain" : "contains")
    }
    case "gte":
    case "lte": {
      const x = asNumber(actual)
      const e = asNumber(reference)
      if (x === undefined || e === undefined) return fail("not a number")
      return (a.op === "gte" ? x >= e : x <= e) ? null : fail(a.op === "gte" ? "too small" : "too large")
    }
    case "len_eq": {
      const len = lengthOf(actual)
      const e = asNumber(reference)
      return len !== undefined && e !== undefined && len === e ? null : fail("wrong length")
    }
    case "len_delta": {
      // `value` is the expected growth; the reference is the earlier array (a `prior` ref).
      const len = lengthOf(actual)
      const base = lengthOf(reference)
      const delta = asNumber(a.value)
      if (!usesPrior || len === undefined || base === undefined || delta === undefined) return fail("len_delta needs an array, a numeric value and a prior ref")
      return len - base === delta ? null : fail("wrong length change")
    }
  }
}

// ── standalone snippet for HTML blocks ──────────────────────────────────────

/**
 * Self-contained browser JS defining `courseStateCode(payload)`, which returns the same code as
 * `encodeStateCode`. Paste it in a block that emits step codes; it has no dependency.
 */
export const STATE_CODE_SNIPPET = `function courseStateCode(payload){
  function canon(v){
    if(v===null||typeof v!=="object")return JSON.stringify(v);
    if(Array.isArray(v))return "["+v.map(canon).join(",")+"]";
    return "{"+Object.keys(v).sort().filter(function(k){return v[k]!==undefined}).map(function(k){return JSON.stringify(k)+":"+canon(v[k])}).join(",")+"}";
  }
  var bytes=new TextEncoder().encode(canon(payload));
  var table=[];
  for(var n=0;n<256;n++){var c=n;for(var k=0;k<8;k++)c=c&1?0xEDB88320^(c>>>1):c>>>1;table[n]=c>>>0}
  var crc=0xFFFFFFFF;
  for(var i=0;i<bytes.length;i++)crc=table[(crc^bytes[i])&255]^(crc>>>8);
  crc=(crc^0xFFFFFFFF)>>>0;
  var bin="";
  for(i=0;i<bytes.length;i++)bin+=String.fromCharCode(bytes[i]);
  var b64=btoa(bin).replace(/\\+/g,"-").replace(/\\//g,"_").replace(/=+$/,"");
  return "CSC1."+b64+"."+("00000000"+crc.toString(16)).slice(-8);
}`
