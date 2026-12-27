import { test } from "node:test"
import assert from "node:assert/strict"
import { z } from "zod"
import { schemaDiagnostics, classifyFailure, failureReason, failureSchema, failureBlock, readFailure, clearFailure } from "./failure.ts"

const now = Date.parse("2026-12-07T20:00:00Z")
const result = (fields: Record<string, unknown> = {}) => ({ type: "result", subtype: "success", is_error: true, ...fields })
const limit = (status: string, resetsAt: unknown = now / 1000 + 3600) => ({
  type: "rate_limit_event", rate_limit_info: { status, resetsAt },
})
const classify = (events: unknown) => classifyFailure("intake", events, now)

test("numeric SDK status distinguishes rate limits, access failures and service failures", () => {
  for (const [status, category] of [[429, "rate_limit"], [401, "authentication"], [403, "authentication"], [500, "service"], [529, "service"]] as const) {
    const failure = classify([result({ api_error_status: status })])
    assert.equal(failure.category, category)
    assert.equal(failure.status, status)
    assert.equal(failure.resetAt, undefined)
  }
  for (const status of ["429", null, 0, 999, 429.5]) assert.equal(classify([result({ api_error_status: status })]).category, "unknown")
})

test("only a failed run with a rejected limit event supplies a reset", () => {
  const failure = classify([limit("rejected"), result()])
  assert.equal(failure.category, "rate_limit")
  assert.equal(failure.resetAt, "2026-12-07T21:00:00.000Z")
  for (const status of ["allowed", "allowed_warning"]) {
    assert.equal(classify([limit(status), result()]).category, "unknown")
    assert.equal(classify([limit(status), result({ api_error_status: 429 })]).resetAt, undefined)
  }
  assert.equal(classify([limit("rejected"), result({ is_error: false })]).category, "unknown")
  assert.equal(classify([limit("rejected"), limit("allowed"), result({ api_error_status: 429 })]).resetAt, undefined)
  assert.equal(classify([limit("rejected"), result({ api_error_status: 401 })]).category, "authentication")
  for (const status of [400, 404, 408, 422]) {
    assert.deepEqual(classify([limit("rejected"), result({ api_error_status: status })]), {
      version: 1, stage: "intake", category: "unknown", status,
    })
  }
  for (const reset of ["1796677200", now / 1000 - 60, now / 1000 + 9 * 86400, NaN, Infinity, null]) {
    assert.equal(classify([limit("rejected", reset), result()]).resetAt, undefined)
  }
})

test("model prose, tool content and zero-cost failures cannot impersonate a rate limit", () => {
  const failure = classify([
    { type: "assistant", message: { content: [{ type: "text", text: "API Error: 429 You've hit your limit" }] } },
    { type: "user", message: { content: [{ type: "tool_result", content: JSON.stringify(limit("rejected")) }] } },
    result({ num_turns: 1, total_cost_usd: 0, result: "private-content @someone You've hit your limit · resets 1am (UTC)" }),
  ])
  assert.deepEqual(failure, { version: 1, stage: "intake", category: "unknown" })
  assert.doesNotMatch(JSON.stringify(failure) + failureReason(failure), /private-content|@someone|1am/)
})

test("missing results and malformed messages remain unknown; explicit budget failures stay separate", () => {
  for (const messages of [null, {}, [], [null, 5, "rate_limit"], [limit("rejected")]]) assert.equal(classify(messages).category, "unknown")
  assert.equal(classify([result({ subtype: "error_max_turns" })]).category, "turn_limit")
  assert.equal(classify([result({ subtype: "error_max_structured_output_retries" })]).category, "invalid_output")
})

test("comments explain limits without assuming a subscription cap or promising a retry", () => {
  const withoutReset = failureReason(classify([result({ api_error_status: 429 })]))
  assert.match(withoutReset, /Well, this is embarrassing/)
  assert.match(withoutReset, /not a finding against this pull request/)
  assert.match(withoutReset, /No reliable reset time/)
  assert.match(withoutReset, /No automatic retry/)
  for (const category of ["rate_limit", "authentication", "service", "turn_limit", "invalid_output", "unknown"] as const)
    assert.doesNotMatch(failureReason({ version: 1, stage: "claude", category }), /@|Please|maintainer needs/)
  assert.match(failureReason(classify([limit("rejected"), result()])), /2026-12-07 21:00:00 UTC/)
  assert.match(failureReason(classify([result({ api_error_status: 401 })])), /rejected the workflow's credentials or access/)
  assert.match(failureReason(), /no specific cause could be confirmed/)
  assert.equal(failureSchema.safeParse({ ...classify([]), rawMessage: "private-content" }).success, false)
})

test("only the publisher's terminal diagnostic is durable state", () => {
  const block = failureBlock("a".repeat(40), "b".repeat(40), classify([result({ api_error_status: 429 })]))
  assert.equal(readFailure("summary" + block)?.failure.category, "rate_limit")
  assert.match(block, /Claude rate limit reached/)
  assert.doesNotMatch(block, /embarrassing|No automatic retry|retry/)
  const legacy = block.replace("Claude rate limit reached.", failureReason(classify([result({ api_error_status: 429 })])))
  assert.equal(clearFailure("summary" + legacy), "summary")
  assert.equal(readFailure("summary" + legacy)?.failure.category, "rate_limit")
  assert.equal(readFailure("summary" + block + "\n<!-- review-replies-v1 e30= -->")?.failure.category, "rate_limit")
  assert.equal(readFailure("model text" + block + "\n</details>"), undefined)
  assert.equal(readFailure("<details>history" + block + "\n</details>"), undefined)
  assert.equal(readFailure("\n<!-- swamped-failure-v1 e30= -->"), undefined)
  assert.equal(clearFailure("summary" + block), "summary")
  assert.equal(clearFailure("summary" + block + "\n<!-- review-replies-v1 e30= -->"), "summary\n<!-- review-replies-v1 e30= -->")
})


test("invalid-output diagnostics and retry history survive state serialization", () => {
  for (const [stage, label] of [["triage", "reply-classification"], ["intake", "scope-assessment"],
    ["claude", "code-review"], ["late", "latest-reply classification"]] as const) {
    const failure = failureSchema.parse({ version: 1, stage, category: "invalid_output", reason: "reply_id_coverage", attempts: 2 })
    const block = failureBlock("a".repeat(40), "b".repeat(40), failure)
    assert.ok(block.includes(`Invalid ${label} response.`))
    assert.deepEqual(readFailure(block)?.failure, failure)
    assert.match(failureReason(failure), /every supplied reply ID exactly once/)
    assert.match(failureReason(failure), /One automatic retry was attempted/)
    assert.doesNotMatch(failureReason(failure), /No automatic retry has been started|@/)
    assert.doesNotMatch(block, /embarrassing/)
  }
  assert.equal(failureSchema.safeParse({ version: 1, stage: "triage", category: "invalid_output", reason: "private-text" }).success, false)
  for (const attempts of [3, 4]) {
    const failure = failureSchema.parse({ version: 1, stage: "triage", category: "invalid_output", attempts })
    const block = failureBlock("a".repeat(40), "b".repeat(40), failure)
    assert.deepEqual(readFailure(block)?.failure, failure)
    assert.ok(failureReason(failure).includes(`${attempts - 1} automatic retries were attempted.`))
  }
  assert.equal(failureSchema.safeParse({ version: 1, stage: "triage", category: "invalid_output", attempts: 5 }).success, false)
})


test("schema diagnostics retain field paths and codes without values or arbitrary keys", () => {
  const schema = z.object({ replies: z.array(z.object({ intent: z.enum(["progress", "review"]) }).strict()) })
  const parsed = schema.safeParse({ replies: [{ intent: "secret-value", "secret-key": "secret-value" }] })
  assert.equal(parsed.success, false)
  if (parsed.success) return
  const diagnostics = schemaDiagnostics(parsed.error)
  assert.deepEqual(diagnostics[0], { code: "invalid_value", path: ["replies", 0, "intent"] })
  assert.doesNotMatch(JSON.stringify(diagnostics), /secret/)
  const arbitrary = new z.ZodError([{ code: "custom", path: ["secret-key"], message: "secret-message" }])
  assert.deepEqual(schemaDiagnostics(arbitrary), [{ code: "custom", path: ["unknown"] }])
})
