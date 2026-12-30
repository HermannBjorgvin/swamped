import { asksForReview } from "./policy.ts"
import { InvalidOutput } from "./failure.ts"
import { createHash } from "node:crypto"
import { z } from "zod"
import { answer, replyDecision, type Intake } from "./intake.ts"

export type Reply = {
  id: string; login: string; at: string; body: string; state?: string
  origin: { kind: "conversation" | "review" | "inline"; thread?: string; path?: string; root?: string }
}
const cursorSchema = z.object({ at: z.string(), versions: z.array(z.string()) })
export type Cursor = z.infer<typeof cursorSchema>
const marker = /\n<!-- review-replies-v1 ([A-Za-z0-9+/=]+) -->$/
export const versionOf = (r: Reply) => createHash("sha256").update(JSON.stringify(r)).digest("hex")
export function readCursor(body: string): Cursor | undefined {
  const match = marker.exec(body)
  return match ? cursorSchema.parse(JSON.parse(Buffer.from(match[1], "base64").toString("utf8"))) : undefined
}
export function unhandled(replies: Reply[], cursor?: Cursor) {
  return replies.filter(r => !cursor || r.at > cursor.at || r.at === cursor.at && !cursor.versions.includes(versionOf(r)))
}
export function checkpoint(body: string, replies: Reply[], prior?: Cursor) {
  const at = replies.reduce((at, r) => r.at > at ? r.at : at, prior?.at || "")
  const versions = [...new Set([
    ...(prior?.at === at ? prior.versions : []), ...replies.filter(r => r.at === at).map(versionOf),
  ])]
  if (!at) return body.replace(marker, "")
  return body.replace(marker, "") + "\n<!-- review-replies-v1 " + Buffer.from(JSON.stringify({ at, versions })).toString("base64") + " -->"
}
const result = z.object({
  id: z.string().min(1), intent: z.enum(["progress", "review"]),
  feature: z.enum(["none", "accept", "defer"]), split: z.enum(["none", "keep", "split"]),
}).strict()
const batch = z.object({ replies: z.array(result) }).strict()
export const batchSchema = z.toJSONSchema(batch, { target: "draft-7" })
export type Decisions = z.infer<typeof batch>["replies"]
export function decisions(value: unknown, replies: Reply[]): Decisions {
  const parsed = batch.parse(value).replies
  const expected = new Set(replies.map(r => r.id))
  if (parsed.length !== expected.size || new Set(parsed.map(r => r.id)).size !== parsed.length ||
      parsed.some(r => !expected.has(r.id))) throw new InvalidOutput("reply_id_coverage")
  for (const { id, ...decision } of parsed)
    if (!replyDecision.safeParse(decision).success) throw new InvalidOutput("invalid_reply_decision")
  // Model output order has no authority. Apply authenticated GitHub chronology.
  return replies.map(r => parsed.find(d => d.id === r.id)!)
}
// Accept a standalone request or a GitHub reply quoting the current feature question.
// Never turn an unrelated quoted conversation or an inline comment into permission.
export function requestsReview(reply: Reply, owner: string, prior?: Intake) {
  if (reply.origin.kind !== "conversation" || reply.login.toLowerCase() !== owner.toLowerCase()) return false
  if (asksForReview(reply.body)) return true
  if (!prior?.feature) return false
  const lines = reply.body.trim().split(/\r?\n/)
  const end = lines.findIndex(line => !line.startsWith(">"))
  if (end < 1 || lines[end].trim()) return false
  const quoted = lines.slice(0, end).map(line => line.replace(/^> ?/, "")).join("\n")
    .replace(/\s*<!-- scope-attention:[a-f0-9]+ -->$/, "").trim()
  return quoted === `@${owner}, ${prior.feature}` && asksForReview(lines.slice(end).join("\n"))
}

export function applyReplies(state: Intake, prior: Intake | undefined, results: Decisions, replies: Reply[],
  owner: string, author: string, questionCreated?: string) {
  for (const decision of results) {
    const reply = replies.find(r => r.id === decision.id)
    if (!reply) throw Error("Unknown reply identity")
    state = answer(state, prior, decision, {
      requestsReview: requestsReview(reply, owner, prior),
      owner: reply.login.toLowerCase() === owner.toLowerCase(),
      author: reply.login.toLowerCase() === author.toLowerCase(),
      fresh: !!questionCreated && Date.parse(reply.at) >= Date.parse(questionCreated),
    })
  }
  return state
}
