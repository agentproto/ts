import { controlUi, HIDDEN_KEYS } from "./controls.js"
import { checkJsonSchema } from "./json.js"
import type { Issue, LoadedCourse, LoadedStep } from "./load.js"
import { walkComponents } from "./mdx.js"
import { stepControls, type Control, type Ref } from "./schema.js"

/** Authoring rules R1 to R8, references, uniqueness and the non-leak check (§1.3, §6.2). */

const NEEDS_PROOF = (c: Control) => c.blocking && c.type !== "declare" && c.type !== "human"

/** Reads an emitted block's JSON Schema; null when the file is unreadable or not JSON. */
export function readBlockSchema(course: LoadedCourse, path: string): unknown | null {
  try {
    return JSON.parse(course.readText(path))
  } catch {
    return null
  }
}

/** Keys and verbatim secrets that must never appear in what a card sends. Returns what leaked. */
export function findLeaks(step: LoadedStep): string[] {
  const h = step.header
  const payload = {
    prompt: h.prompt,
    understands: h.understands,
    writes: h.writes.map(({ id, type, frame, required, fields }) => ({ id, type, frame, required, fields })),
    blocks: h.blocks.map(({ id, explains }) => ({ id, explains })),
    controls: stepControls(h).map(controlUi),
    body: step.tree,
  }
  const secrets: string[] = []
  if (h.agent_instruction_after_write) secrets.push(h.agent_instruction_after_write)
  for (const c of stepControls(h)) {
    if (c.type === "judge") secrets.push(c.rubric, ...c.criteria.map((k) => k.text), ...(c.expected ? [c.expected] : []))
  }
  const found: string[] = []
  const hidden = new Set<string>(HIDDEN_KEYS)
  const walk = (v: unknown, path: string) => {
    if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${path}[${i}]`))
    else if (v && typeof v === "object") {
      for (const [k, x] of Object.entries(v)) {
        if (hidden.has(k)) found.push(`${path}.${k}`)
        walk(x, `${path}.${k}`)
      }
    }
  }
  walk(payload, "card")
  const text = JSON.stringify(payload)
  for (const s of secrets) if (s.trim() !== "" && text.includes(JSON.stringify(s).slice(1, -1))) found.push(`text of "${s.slice(0, 30)}"`)
  return found
}

export function lintCourse(course: LoadedCourse): Issue[] {
  const issues: Issue[] = []
  const add = (where: string, code: string, message: string, severity: Issue["severity"] = "error") => issues.push({ severity, code, where, message })
  const H = course.header
  const stepIds = new Set(course.steps.map((s) => s.header.id))

  // Course header cross-references
  const variantIds = new Set<string>()
  for (const v of H.variants) {
    if (variantIds.has(v.id)) add("COURSE.md", "schema", `variant "${v.id}" is declared twice`)
    variantIds.add(v.id)
    for (const id of Object.keys(v.steps)) if (!stepIds.has(id)) add("COURSE.md", "reference", `variant "${v.id}" names an unknown step "${id}"`)
  }
  if (!variantIds.has(H.default_variant)) add("COURSE.md", "reference", `default_variant "${H.default_variant}" is not a variant`)
  const trackIds = new Set(H.tracks.map((t) => t.id))
  if (trackIds.size !== H.tracks.length) add("COURSE.md", "schema", "two tracks share an id")
  if (H.default_track !== undefined && !trackIds.has(H.default_track)) add("COURSE.md", "reference", `default_track "${H.default_track}" is not a track`)
  for (const key of ["lighten_order", "lighten_never"] as const)
    for (const id of H[key] ?? []) if (!stepIds.has(id)) add("COURSE.md", "reference", `${key} names an unknown step "${id}"`)
  if (course.hasChecksDir) add("checks", "checks_ignored", "checks/ is ignored by the v1 engine", "warning")

  const emitsByStep = new Map<string, string[]>()
  for (const s of course.steps) emitsByStep.set(s.header.id, s.header.blocks.filter((b) => b.emits).map((b) => b.id))

  for (const step of course.steps) {
    const h = step.header
    const where = step.file
    const err = (code: string, message: string) => add(where, code, message)
    const controls = stepControls(h)
    const writeIds = h.writes.map((w) => w.id)
    const writes = new Map(h.writes.map((w) => [w.id, w]))
    const required = h.writes.filter((w) => w.required)

    if (new Set(writeIds).size !== writeIds.length) err("schema", "two writes share an id")
    if (new Set(h.blocks.map((b) => b.id)).size !== h.blocks.length) err("schema", "two blocks share an id")
    for (const w of h.writes) {
      if (w.type === "values" && (!w.fields || w.fields.length === 0)) err("schema", `write "${w.id}" is of type values and needs fields`)
      if (w.type !== "values" && w.fields) err("schema", `write "${w.id}" has fields but is not of type values`)
      for (const f of w.fields ?? []) if (f.kind === "choice" && !(f.options && f.options.length > 0)) err("schema", `field "${f.key}" of "${w.id}" is a choice and needs options`)
    }

    // R1, R2
    if (required.length > 0) {
      const frames = h.writes.map((w) => w.frame).filter((f): f is string => f !== undefined)
      if (h.prompt !== null && !frames.includes(h.prompt)) err("R1", "a step with a required write: prompt must be null or exactly the empty frame of a write")
      if (!h.agent_instruction_after_write) err("R2", "a step with a required write needs agent_instruction_after_write")
    }
    // prompt_write names a text write (R1 and R2 then apply when it is required)
    if (h.prompt_write !== undefined) {
      const w = writes.get(h.prompt_write)
      if (!w) err("reference", `prompt_write "${h.prompt_write}" is not a write of the step`)
      else if (w.type !== "text") err("reference", `prompt_write "${h.prompt_write}" must be a text write`)
    }
    // R5
    if (h.led_by === "agent" && !h.agent_instruction) err("R5", "led_by agent requires agent_instruction")

    // Controls
    const ids = controls.map((c) => c.id)
    if (Array.isArray(h.control)) {
      if (ids.some((id) => id === undefined)) err("schema", "with several controls every control needs an id")
      const named = ids.filter((id): id is string => id !== undefined)
      if (new Set(named).size !== named.length) err("schema", "two controls share an id")
    }
    controls.forEach((c, n) => {
      const tag = `control ${c.id ?? n + 1} (${c.type})`
      // R4
      if (NEEDS_PROOF(c) && (!c.hints || c.hints.length === 0)) err("R4", `${tag}: a blocking control needs at least one hint`)
      // R8
      if (c.input !== undefined) {
        const w = writes.get(c.input)
        if (!w) err("R8", `${tag}: input "${c.input}" is not a write of the step`)
        else {
          if (!w.required) err("R8", `${tag}: input "${c.input}" must be a required write`)
          if (w.type === "drawing") err("R3", `${tag}: a drawing cannot be an input`)
        }
      } else if (c.type === "judge") err("R8", `${tag}: a judge control needs input`)
      checkControl(c, tag, err)
    })

    // Blocks, files (R6, R7)
    for (const b of h.blocks) {
      if (!course.exists(b.file)) err("R6", `block "${b.id}": file "${b.file}" does not exist`)
      if (b.emits) {
        if (!course.exists(b.emits.schema)) err("R6", `block "${b.id}": schema "${b.emits.schema}" does not exist`)
        else {
          const schema = readBlockSchema(course, b.emits.schema)
          const problems = schema === null ? ["not valid JSON"] : checkJsonSchema(schema)
          if (problems.length > 0) err("R7", `block "${b.id}": schema is not a usable JSON Schema (${problems[0]})`)
        }
      }
    }
    if (h.recovery && !course.exists(h.recovery)) err("R6", `recovery file "${h.recovery}" does not exist`)
    for (const c of controls) {
      if (c.type !== "state-code") continue
      for (const slot of c.codes) {
        const where2 = [h.id, ...(slot.accepts_steps ?? [])]
        for (const s of slot.accepts_steps ?? []) if (!stepIds.has(s)) err("reference", `code "${slot.id}" accepts an unknown step "${s}"`)
        if (!where2.some((s) => (emitsByStep.get(s) ?? []).length > 0)) err("R7", `code "${slot.id}": no block of the accepted steps emits a code`)
        for (const a of slot.assertions) {
          if (a.ref && "prior" in a.ref && !stepIds.has(a.ref.prior.step)) err("reference", `code "${slot.id}": prior step "${a.ref.prior.step}" does not exist`)
          const needsRef = a.op === "len_delta"
          if (needsRef && !(a.ref && "prior" in a.ref && typeof a.value === "number")) err("schema", `code "${slot.id}": len_delta needs a prior ref and a numeric value`)
          if (!needsRef && !["exists", "absent"].includes(a.op) && a.value === undefined && !a.ref) err("schema", `code "${slot.id}": ${a.op} on ${a.path} needs a value or a ref`)
          if (a.op === "approx" && a.tolerance === undefined) err("schema", `code "${slot.id}": approx on ${a.path} needs a tolerance`)
        }
      }
    }
    const refs: Ref[] = []
    for (const c of controls) {
      if (c.type === "number" && typeof c.expected !== "number") refs.push(c.expected)
      if (c.type === "prediction") {
        if (c.observed && typeof c.observed.expected !== "number") refs.push(c.observed.expected)
        for (const v of Object.values(c.expected_prediction ?? {})) if (typeof v === "object") refs.push(v)
      }
      if (c.type === "state-code") for (const s of c.codes) for (const a of s.assertions) if (a.ref && "file" in a.ref) refs.push(a.ref)
    }
    for (const r of refs) {
      if (!r.file.startsWith("exemple/")) err("R6", `reference "${r.file}" must be under exemple/`)
      else if (!course.exists(r.file)) err("R6", `reference file "${r.file}" does not exist`)
      else {
        try {
          course.resolveRef(r)
        } catch (e) {
          err("R6", `reference ${r.file}#${r.pointer}: ${(e as Error).message}`)
        }
      }
    }

    // MDX references
    for (const node of walkComponents(step.tree)) {
      const p = node.props
      if (node.name === "Field" && !writes.has(p.id!)) err("mdx_ref", `<Field id="${p.id}"> names no write of the step`)
      if (node.name === "Block" && !h.blocks.some((b) => b.id === p.id)) err("mdx_ref", `<Block id="${p.id}"> names no block of the step`)
      if (node.name === "Prompt" && h.prompt === null) err("mdx_ref", "<Prompt /> but the step has no prompt")
      if (node.name === "Cards" || node.name === "Choice") {
        const want = node.name === "Cards" ? "cards" : "choice"
        if (!controls.some((c) => c.id === p.control && c.type === want)) err("mdx_ref", `<${node.name} control="${p.control}"> names no ${want} control of the step`)
      }
    }

    for (const leak of findLeaks(step)) err("leak", `the card payload would carry ${leak}`)
  }
  return issues
}

function checkControl(c: Control, tag: string, err: (code: string, message: string) => void): void {
  switch (c.type) {
    case "choice": {
      const ids = c.options.map((o) => o.id)
      if (new Set(ids).size !== ids.length) err("schema", `${tag}: two options share an id`)
      for (const id of c.correct) if (!ids.includes(id)) err("schema", `${tag}: correct "${id}" is not an option`)
      if (!c.multiple && c.correct.length !== 1) err("schema", `${tag}: a single-choice control has exactly one correct option`)
      break
    }
    case "cards": {
      const items = c.items.map((i) => i.id)
      const buckets = c.buckets.map((b) => b.id)
      if (new Set(items).size !== items.length || new Set(buckets).size !== buckets.length) err("schema", `${tag}: duplicate item or bucket id`)
      for (const id of items) {
        const b = c.expected[id]
        if (b === undefined) err("schema", `${tag}: expected has no entry for item "${id}"`)
        else if (!buckets.includes(b)) err("schema", `${tag}: expected puts "${id}" in unknown bucket "${b}"`)
      }
      for (const id of Object.keys(c.expected)) if (!items.includes(id)) err("schema", `${tag}: expected names unknown item "${id}"`)
      for (const id of Object.keys(c.item_hints ?? {})) if (!items.includes(id)) err("schema", `${tag}: item_hints names unknown item "${id}"`)
      break
    }
    case "prediction": {
      const items = new Map(c.items.map((i) => [i.id, i]))
      if (items.size !== c.items.length) err("schema", `${tag}: two items share an id`)
      for (const i of c.items) if (i.kind === "direction" && !(i.options && i.options.length >= 2)) err("schema", `${tag}: direction item "${i.id}" needs at least two options`)
      for (const id of Object.keys(c.expected_prediction ?? {})) if (!items.has(id)) err("schema", `${tag}: expected_prediction names unknown item "${id}"`)
      if (c.expected_prediction && !c.observed) err("schema", `${tag}: expected_prediction without observed has no use`)
      break
    }
    case "state-code": {
      const ids = c.codes.map((s) => s.id)
      if (new Set(ids).size !== ids.length) err("schema", `${tag}: two code slots share an id`)
      break
    }
    case "judge": {
      const ids = c.criteria.map((k) => k.id)
      if (new Set(ids).size !== ids.length) err("schema", `${tag}: two criteria share an id`)
      break
    }
    default:
      break
  }
}
