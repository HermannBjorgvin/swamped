import { z } from "zod"

export const findingDetail = z.string().trim().min(1).max(800)
export const reviewIncludes = z.array(z.string().trim().min(1).max(240)).max(4).optional()

export const assessment = z.object({
  complete: z.boolean(),
  summary: z.string().min(1).max(1500),
  includes: reviewIncludes,
  findings: z.array(
    z.object({
      thread: z.string().max(100),
      status: z.enum(["fixed", "justified", "blocking", "needs_evidence", "verified", "highlight", "preference", "nit"]),
      detail: findingDetail,
      path: z.string().max(300),
      line: z.number().int().nonnegative(),
    }),
  ),
})
// Claude Code validates --json-schema with a draft-07 validator.
export const reviewOutputSchema = z.toJSONSchema(assessment, { target: "draft-7" })

export type Assessment = z.infer<typeof assessment>
export interface Input {
  active: boolean
  sha: string
  ci: "passed" | "pending" | "failed" | "awaiting maintainer approval" | "no checks reported yet" | "skipped or neutral" | "action required" | "unavailable" | "failed; also awaiting maintainer approval"
  gaps: string[]
  threads: string[]
}
export function verdict(input: Input, review: Assessment | null) {
  if (!input.active) return "Inactive"
  if (input.gaps.length) return "Review incomplete"
  if (!review) return "Review needed"
  if (!review.complete || input.threads.some(id => !review.findings.some(f => f.thread === id))) return "Review incomplete"
  if (review.findings.some(f => f.status === "blocking")) return "Changes requested"
  if (review.findings.some(f => f.status === "needs_evidence" || f.status === "preference")) return "Waiting for author"
  return "Recommend merge"
}
