import { replayExamples, type ReplayOptions, type StepReplay } from "./examples.js"
import { lintCourse } from "./lint.js"
import { readCourse, type Issue, type LoadedCourse } from "./load.js"

export interface ValidationReport {
  /** True when no issue has severity `error`. */
  ok: boolean
  course?: { id: string; version: string; title: string }
  issues: Issue[]
  steps: StepReplay[]
  /** Minutes per variant: steps played or provided (computed, never written by the author). */
  durations: { variant: string; minutes: number }[]
}

export function variantMinutes(course: LoadedCourse): { variant: string; minutes: number }[] {
  return course.header.variants.map((v) => ({
    variant: v.id,
    minutes: course.steps.filter((s) => (v.steps[s.header.id] ?? "play") !== "skip").reduce((sum, s) => sum + s.header.duration_min, 0),
  }))
}

/** Loads, lints and replays a course folder. The shape never throws on a bad course: problems are in `issues`. */
export async function validateCourse(dir: string, opts: ReplayOptions = {}): Promise<ValidationReport> {
  const { course, issues } = readCourse(dir)
  if (!course) return { ok: false, issues, steps: [], durations: [] }
  issues.push(...lintCourse(course))
  const replay = await replayExamples(course, opts)
  issues.push(...replay.issues)
  return {
    ok: !issues.some((i) => i.severity === "error"),
    course: { id: course.header.id, version: course.header.version, title: course.header.title },
    issues,
    steps: replay.steps,
    durations: variantMinutes(course),
  }
}
