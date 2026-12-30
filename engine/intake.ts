import { z } from "zod"
import { findingDetail, reviewIncludes } from "./verdict.ts"

const legacyIntakeHeading = "## Clawdmeter PR intake"
const intakeMarker = /\n<!-- intake-v1 ([A-Za-z0-9+/=]+) -->$/
const statusMarker = /^(## (?:Review status|[^\n]+ PR review))\n<!-- intake-v2 ([A-Za-z0-9+/=]+) -->/
const scopeBlock = /\n\n<!-- swamped-scope -->[\s\S]*?<!-- \/swamped-scope -->/g

export function isIntakeComment(body: string | null | undefined): boolean {
  return !!body && (body.startsWith(legacyIntakeHeading + "\n") || intakeMarker.test(body))
}
const question = z.string().trim().max(700)
const decision = z.discriminatedUnion("decision", [
  z.object({ decision: z.literal("proceed") }).strict(),
  z.object({ decision: z.literal("ask"), question: question.min(1) }).strict(),
])
export const maxHighlights = 3
export const picks = z.object({
  labels: z.array(z.string()).max(3), related: z.array(z.number().int().positive()).max(5),
}).strict()
export const discoverySchema = z.toJSONSchema(picks, { target: "draft-7" })
export const proposal = z.object({
  discovery: picks.optional(), feature: decision, split: decision, includes: reviewIncludes,
  highlights: z.array(z.string().trim().min(1).max(300)).max(maxHighlights).optional(),
}).strict()
export const intakeOutputSchema = z.toJSONSchema(proposal, { target: "draft-7" })

// Keep the persisted intake format compatible; only explicit asks create questions.
export function proposalQuestions(value: unknown) {
  const scope = proposal.parse(value)
  return {
    feature: scope.feature.decision === "ask" ? scope.feature.question : "",
    split: scope.split.decision === "ask" ? scope.split.question : "",
    ...(scope.includes ? { includes: scope.includes } : {}),
    ...(scope.highlights ? { highlights: scope.highlights } : {}),
  }
}
// Claude accepts a plain object schema; discriminated unions emit unsupported oneOf.
const replyShape = z.object({
  intent: z.enum(["progress", "review"]),
  feature: z.enum(["none", "accept", "defer"]),
  split: z.enum(["none", "keep", "split"]),
}).strict()
export const replyOutputSchema = z.toJSONSchema(replyShape, { target: "draft-7" })
export const replyDecision = replyShape.refine(
  reply => reply.intent !== "progress" || (reply.feature === "none" && reply.split === "none"),
  "Progress updates cannot carry intake decisions",
)
export type ReplyDecision = z.infer<typeof replyDecision>
// Persist both short intake highlights and full code-review findings.
const questions = z.object({
  feature: question, split: question, includes: reviewIncludes,
  highlights: z.array(findingDetail).max(maxHighlights).optional(),
})
const record = questions.extend({
  head: z.string().min(1),
  base: z.string().default(""), // Older intake records require fresh classification.
  reviewDue: z.boolean().default(false),
  featurePreapproved: z.boolean().optional(),
  autoScope: z.boolean().optional(),
  reviewRequested: z.boolean().optional(),
  featureDecision: z.enum(["open", "accepted", "deferred"]),
  splitDecision: z.enum(["open", "keep", "splitting"]),
  questionAt: z.iso.datetime().optional(),
})
export type Intake = z.infer<typeof record>

export function parseIntake(json: string): Intake {
  return record.parse(JSON.parse(json))
}

export function readIntake(body: string): Intake {
  const status = statusMarker.exec(body)
  if (status) return parseIntake(Buffer.from(status[2], "base64").toString("utf8"))
  const marker = intakeMarker.exec(body)
  if (!marker) throw Error("Unrecognized intake record")
  return parseIntake(Buffer.from(marker[1], "base64").toString("utf8"))
}

export const hasStatusIntake = (body: string) => statusMarker.test(body)
export const clearIntake = (body: string) => body.replace(statusMarker, "$1").replace(scopeBlock, "")

// Keep machine state at the beginning, outside historical assessments and the
// terminal failure/reply markers. Only authenticated bot comments are read.
export function withIntake(body: string, state: Intake) {
  const clean = clearIntake(body)
  const marker = "<!-- intake-v2 " + Buffer.from(JSON.stringify(record.parse(state))).toString("base64") + " -->"
  return clean.replace(/^(## (?:Review status|[^\n]+ PR review))\n/, "$1\n" + marker + "\n")
}

export function reconcile(head: string, base: string, next: z.infer<typeof questions>, prior?: Intake,
  ownerAuthored = false, featurePreapproved = false, autoScope = false): Intake {
  const sameRevision = prior?.head === head && prior.base === base
  if (sameRevision && !!prior.autoScope !== autoScope) next = { ...next, split: prior.split }
  // A workflow pin or other base change cannot release an explicit hold on unchanged work.
  if (prior?.featureDecision === "deferred" && prior.head === head) next = { ...next, feature: prior.feature }
  const featureDecision = prior && prior.feature === next.feature && (prior.base === base || prior.featureDecision === "deferred")
    ? prior.featureDecision : "open"
  return {
    ...next, head, base, reviewDue: false, autoScope,
    reviewRequested: !!prior?.reviewRequested && prior.base === base && prior.feature === next.feature,
    // Recompute policy on each review. It must never become a durable human approval.
    featurePreapproved: !!next.feature && featurePreapproved,
    // Authorship approves the feature, but does not override an explicit deferral.
    featureDecision: ownerAuthored && featureDecision === "open" ? "accepted" : featureDecision,
    splitDecision: prior?.base === base && prior.split === next.split ? prior.splitDecision : "open",
    ...(prior?.questionAt ? { questionAt: prior.questionAt } : {}),
  }
}

export function waitingOn(state: Intake) {
  if (state.feature && (state.featureDecision === "deferred" ||
      state.featureDecision === "open" && !state.featurePreapproved && !state.reviewRequested)) return "feature"
  if (state.split && state.splitDecision !== "keep") return "split"
  return "ready"
}

export function sameQuestion(a: Intake | undefined, b: Intake) {
  const gate = waitingOn(b)
  return !!a && a.base === b.base && gate !== "ready" && waitingOn(a) === gate && a[gate] === b[gate]
}

export function answer(state: Intake, prior: Intake | undefined, reply: ReplyDecision, who: {
  author: boolean; owner: boolean; fresh: boolean; requestsReview?: boolean
}): Intake {
  // Explicit decisions can cover both gates, including a split not yet displayed.
  // Each must still refer to the same scope that existed when the reply arrived.
  if (!who.fresh || !prior || prior.base !== state.base) return state
  if (state.feature && prior.feature === state.feature && who.owner) {
    // Permission to spend a review is distinct from endorsing the product change.
    if (who.requestsReview) return state.featureDecision === "open" && waitingOn(prior) === "feature"
      ? { ...state, reviewRequested: true } : state
    if (reply.feature === "accept") state = { ...state, featureDecision: "accepted" }
    if (reply.feature === "defer") state = { ...state, featureDecision: "deferred" }
  }
  if (state.split && prior.split === state.split && (who.author || who.owner)) {
    if (reply.split === "keep") state = { ...state, splitDecision: "keep" }
    if (reply.split === "split") state = { ...state, splitDecision: "splitting" }
  }
  return state
}
