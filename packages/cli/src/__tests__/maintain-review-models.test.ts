/**
 * `agentproto maintain --review-model-small/--review-model-large/--review-profile`:
 * the reviewer model override (the workflow's `input` layer, above a repo's
 * agentproto.json pin). `--review-profile` alone is refused with exit 2
 * before any daemon contact.
 */

import { describe, it, expect, vi, afterEach } from "vitest"
import { reviewModelWorkflowInputs } from "@agentproto/runtime"
import { parseReviewModels, runMaintain } from "../commands/maintain.js"

afterEach(() => {
	vi.restoreAllMocks()
})

describe("parseReviewModels", () => {
	it("is undefined without a model flag", () => {
		expect(parseReviewModels({})).toBeUndefined()
	})

	it("maps each flag to its role, the profile to every given role", () => {
		expect(parseReviewModels({ "review-model-small": "claude-sonnet-5-5" })).toEqual({
			"review.small": { model: "claude-sonnet-5-5" },
		})
		expect(
			parseReviewModels({
				"review-model-small": "claude-sonnet-5-5",
				"review-model-large": " claude-opus-5-5 ",
				"review-profile": "team",
			}),
		).toEqual({
			"review.small": { model: "claude-sonnet-5-5", profile: "team" },
			"review.large": { model: "claude-opus-5-5", profile: "team" },
		})
	})

	it("refuses --review-profile without a model flag", () => {
		expect(parseReviewModels({ "review-profile": "team" })).toMatch(/--review-profile needs/)
	})

	it("becomes the workflow's reviewModel*/reviewProfile* inputs", () => {
		const models = parseReviewModels({ "review-model-large": "claude-sonnet-5-5", "review-profile": "team" })
		expect(typeof models).not.toBe("string")
		expect(reviewModelWorkflowInputs(models as Exclude<typeof models, string>)).toEqual({
			reviewModelLarge: "claude-sonnet-5-5",
			reviewProfileLarge: "team",
		})
	})
})

describe("agentproto maintain --review-profile", () => {
	it("exits 2 without a model flag, before contacting the daemon", async () => {
		const errChunks: string[] = []
		vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
			errChunks.push(String(chunk))
			return true
		})
		process.env["AGENTPROTO_DAEMON_URL"] = "http://127.0.0.1:9"
		const code = await runMaintain(["--review-profile", "team"])
		expect(code).toBe(2)
		expect(errChunks.join("")).toContain("--review-profile needs")
	})
})
