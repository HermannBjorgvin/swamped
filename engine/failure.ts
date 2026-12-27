import { z } from "zod"

export const outputReason = z.enum([
  "missing_structured_output", "structured_output_retries_exhausted", "schema_validation",
  "reply_id_coverage", "invalid_reply_decision",
])
export class InvalidOutput extends Error {
  readonly reason: z.infer<typeof outputReason>
  constructor(reason: z.infer<typeof outputReason>) { super(reason); this.reason = reason }
}

const schemaField = z.enum(["replies", "id", "intent", "feature", "split", "decision", "question",
  "includes", "highlights", "complete", "summary", "findings", "thread", "status", "detail", "path", "line", "unknown"])
const schemaIssue = z.object({
  code: z.enum(["invalid_type", "invalid_value", "unrecognized_keys", "too_big", "too_small", "invalid_format",
    "invalid_union", "invalid_key", "invalid_element", "not_multiple_of", "custom"]),
  path: z.array(z.union([schemaField, z.number().int().min(0).max(100000)])).max(6),
}).strict()
export function schemaDiagnostics(error: z.ZodError) {
  return error.issues.slice(0, 5).map(issue => schemaIssue.parse({
    code: issue.code,
    path: issue.path.slice(0, 6).map(part => typeof part === "number" && Number.isInteger(part) && part >= 0 && part <= 100000
      ? part : schemaField.safeParse(part).success ? part : "unknown"),
  }))
}

export const failureSchema = z.object({
  version: z.literal(1),
  stage: z.enum(["triage", "discovery", "intake", "claude", "late"]),
  category: z.enum(["rate_limit", "authentication", "service", "turn_limit", "invalid_output", "unknown"]),
  status: z.number().int().min(100).max(599).optional(),
  resetAt: z.iso.datetime().optional(),
  reason: outputReason.optional(),
  attempts: z.number().int().min(1).max(4).optional(),
  validation: z.array(schemaIssue).max(5).optional(),
}).strict()
export type Failure = z.infer<typeof failureSchema>
export type ModelStage = Failure["stage"]

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : {}
}

// Read only SDK protocol fields. Model/tool text must never decide whether to
// retry or be copied to a public comment, log, or artifact.
export function classifyFailure(stage: ModelStage, messages: unknown, now = Date.now()): Failure {
  const failure: Failure = { version: 1, stage, category: "unknown" }
  if (!Array.isArray(messages)) return failure
  const events = messages.map(record)
  const result = events.findLast(event => event.type === "result")
  if (!result || result.is_error !== true) return failure
  const error = events.findLast(event => event.type === "assistant")?.error
  const status = result.api_error_status
  if (typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599) failure.status = status
  if (status === 401 || status === 403) return { ...failure, category: "authentication" }
  if (failure.status && failure.status >= 500) return { ...failure, category: "service" }
  if (result.subtype === "error_max_turns") return { ...failure, category: "turn_limit" }
  if (result.subtype === "error_max_structured_output_retries") return { ...failure, category: "invalid_output", reason: "structured_output_retries_exhausted" }
  if (failure.status === undefined && (error === "authentication_failed" || error === "oauth_org_not_allowed" || error === "cloud_credential_error"))
    return { ...failure, category: "authentication" }
  if (failure.status === undefined && (error === "server_error" || error === "overloaded")) return { ...failure, category: "service" }
  // Earlier quota telemetry must not override a different terminal HTTP error.
  if (failure.status !== undefined && failure.status !== 429) return failure

  const limit = record(events.findLast(event => event.type === "rate_limit_event")?.rate_limit_info)
  if (status !== 429 && error !== "rate_limit" && limit.status !== "rejected") return failure
  failure.category = "rate_limit"
  // A timestamp on an allowed/warning event may describe an unrelated window.
  // Missing, stale or implausible reset times remain unknown; never guess from prose.
  const reset = limit.resetsAt
  if (limit.status === "rejected" && typeof reset === "number" && Number.isFinite(reset)
    && reset * 1000 > now && reset * 1000 <= now + 8 * 24 * 60 * 60 * 1000) {
    failure.resetAt = new Date(reset * 1000).toISOString()
  }
  return failure
}

const responseNames: Record<ModelStage, string> = {
  discovery: "label selection", triage: "reply-classification", intake: "scope-assessment", claude: "code-review", late: "latest-reply classification",
}
const outputDetails: Record<z.infer<typeof outputReason>, string> = {
  missing_structured_output: "Claude finished without the required structured result.",
  structured_output_retries_exhausted: "The Agent SDK exhausted its structured-output retries.",
  schema_validation: "The result did not match the required response schema.",
  reply_id_coverage: "The result did not cover every supplied reply ID exactly once.",
  invalid_reply_decision: "The result marked a reply as a progress update while also assigning a scope decision.",
}
export function invalidOutputReason(failure: Failure) {
  return `The ${responseNames[failure.stage]} response was invalid.` +
    (failure.reason ? " " + outputDetails[failure.reason] : "")
}

export function failureReason(failure?: Failure): string {
  const intro = "Well, this is embarrassing… the review bot hit a snag."
  const stages: Record<ModelStage, string> = {
    discovery: "suggesting labels", triage: "reading the conversation", intake: "assessing the scope",
    claude: "reviewing the code", late: "checking the latest replies",
  }
  const where = failure ? ` It stopped while ${stages[failure.stage]}.` : ""
  let reason: string
  switch (failure?.category) {
    case "rate_limit":
      reason = "Claude reported a rate limit. This can be a usage allowance or temporary throttling; it is not a finding against this pull request."
      if (failure.resetAt) reason += ` Claude reported a reset at **${failure.resetAt.replace("T", " ").replace(".000Z", " UTC")}**. Capacity may still be shared with other sessions after that time.`
      else reason += " No reliable reset time was provided."
      break
    case "authentication":
      reason = "Claude rejected the workflow's credentials or access."
      break
    case "service":
      reason = "Claude reported a service error."
      break
    case "turn_limit":
      reason = "Claude reached the configured turn limit before completing the review."
      break
    case "invalid_output":
      reason = invalidOutputReason(failure)
      break
    default:
      reason = "The workflow could not complete analysis or publication, and no specific cause could be confirmed."
  }
  const retries = (failure?.attempts ?? 1) - 1
  const retry = retries === 0 ? "No automatic retry has been started."
    : (retries === 1 ? "One automatic retry was attempted." : `${retries} automatic retries were attempted.`) +
      " No further retry is scheduled."
  return `${intro}${where}\n\n${reason}\n\n${retry}`
}

const savedFailure = z.object({
  head: z.string().regex(/^[a-f0-9]{40}$/), base: z.string().regex(/^[a-f0-9]{40}$/), failure: failureSchema,
}).strict()
const failureMarker = /\n<!-- swamped-failure-v1 ([A-Za-z0-9+/=]+) -->\n<!-- \/swamped-error -->(?:\n<!-- review-replies-v1 [A-Za-z0-9+/=]+ -->)?$/
// Caller supplies only the authenticated bot summary, never contributor comments.
export function readFailure(body: string): z.infer<typeof savedFailure> | undefined {
  const match = failureMarker.exec(body)
  if (!match || match[1].length > 4096) return undefined
  try { return savedFailure.parse(JSON.parse(Buffer.from(match[1], "base64").toString("utf8"))) }
  catch { return undefined }
}
export function failureBlock(head: string, base: string, failure: Failure) {
  const state = savedFailure.parse({ head, base, failure })
  const reasons: Record<Failure["category"], string> = {
    rate_limit: "Claude rate limit reached.",
    authentication: "Claude authentication failed.",
    service: "Claude service error.",
    turn_limit: "Review turn limit reached.",
    invalid_output: `Invalid ${responseNames[failure.stage]} response.`,
    unknown: "The review could not finish.",
  }
  return "\n<!-- swamped-error -->\n\n" + reasons[failure.category] +
    "\n<!-- swamped-failure-v1 " + Buffer.from(JSON.stringify(state)).toString("base64") + " -->\n<!-- /swamped-error -->"
}
export const clearFailure = (body: string) => body.replace(/\n<!-- swamped-error -->\n\n[^<]*\n<!-- swamped-failure-v1 [A-Za-z0-9+/=]+ -->\n<!-- \/swamped-error -->(?=\n<!-- review-replies-v1 [A-Za-z0-9+/=]+ -->$|$)/, "")
