import { mkdir, readFile, writeFile, appendFile, rm } from "node:fs/promises"
import { writePatches } from "./patches.ts"
import { choices, type Choices, type Suggestions } from "./triage.ts"
import { linkedIssues } from "./linked-issues.ts"
import { snapshot, maintainer } from "./github.ts"
import { reconcile, waitingOn, type Intake } from "./intake.ts"
import { type Assessment } from "./verdict.ts"
import { readCursor, unhandled, type Reply } from "./replies.ts"
import { meaningful, invalidation, addedReplies, type Snapshot } from "./freshness.ts"
import { readFailure, type Failure } from "./failure.ts"
import type { Trigger } from "./policy.ts"

export type Plan = {
  discovery?: Choices; snapshot: Snapshot; prior?: Intake; classify: boolean; forceReview: boolean; pendingReplies: Reply[]; cooldown?: Failure
}
export type Handoff = {
  suggestions?: Suggestions; plan: Plan; validated: Snapshot; review: Assessment | null; scope?: Intake; reuse: boolean; rejection?: string; failure?: Failure
}
export const load = async <T>(path: string): Promise<T> => JSON.parse(await readFile(path, "utf8"))
export const save = async (path: string, data: unknown) => writeFile(path, JSON.stringify(data, null, 2))
export const output = async (data: Record<string, unknown>) => appendFile(process.env.GITHUB_OUTPUT!,
  Object.entries(data).map(([k, v]) => `${k}=${typeof v === "object" ? JSON.stringify(v) : v}\n`).join(""))
export function makePlan(data: Snapshot, trigger: Trigger): Plan {
  const prior = data.context.priorIntake ?? (!data.intake && data.previous.includes(
    `\nIntake checked: \`${data.input.sha}\` · base \`${data.context.base}\`\n`)
    ? reconcile(data.input.sha, data.context.base, { feature: "", split: "" }) : undefined)
  const pendingReplies = unhandled(data.replies, readCursor(data.previous)).filter(meaningful)
  const held = prior && waitingOn(prior) !== "ready"
  // Revisit an unanswered feature gate when automatic scope is enabled, even
  // if an earlier run checkpointed the conversation. Keep explicit decisions.
  const scopeChanged = prior && prior.featureDecision === "open" && !prior.reviewRequested &&
    !!prior.autoScope !== data.context.autoScope && (!data.context.autoScope || waitingOn(prior) === "feature") &&
    !pendingReplies.some(r => r.login.toLowerCase() === maintainer.toLowerCase())
  const classify = prior?.head !== data.input.sha || prior?.base !== data.context.base || !!scopeChanged
  const failed = readFailure(data.previous)
  const reset = failed?.failure.category === "rate_limit" && failed.failure.resetAt
  const cooldown = reset && Date.parse(reset) > Date.now() ? failed!.failure : undefined
  // A known quota reset is retried on the next eligible event, never on a timer.
  const retryDue = !!reset && !cooldown
  const linksOnly = !prior && data.previous.includes("<!-- possibly-related -->") &&
    data.previous.includes("⏳ **Review not requested**")
  const policyChanged = !!prior?.feature && prior.featureDecision === "open" &&
    !!prior.featurePreapproved !== data.context.featurePreapproved
  const forceReview = !!scopeChanged || policyChanged || retryDue || trigger === "review" || trigger === "activity" && classify || (!prior && !data.previous) || linksOnly || !!(held && classify && trigger === "sync")
  return { snapshot: data, prior, classify, forceReview, pendingReplies, cooldown }
}
export async function prepare(number: number, trigger: Trigger) {
  const data = await snapshot(number)
  const plan = makePlan(data, trigger)
  // A push or CI event can replace the opening event during the quiet period.
  if (process.env.SWAMPED_TRIAGE === "true" && data.input.active && !data.previous && !plan.prior &&
      !plan.cooldown && !data.input.gaps.length && !data.context.ownerAuthored)
    plan.discovery = await choices(number, data.context.title)
  await mkdir(".review", { recursive: true })
  for (const file of ["scope-decision.json", "handoff.json", "discovery.json"])
    await rm(".review/" + file, { force: true })
  await save(".review/plan.json", plan)
  await output({ active: data.input.active })
  await save(".review/replies.json", { title: data.context.title, intake: plan.prior,
    previous: data.previous, replies: plan.pendingReplies })
  const { files, ...rest } = data.context
  const issues = plan.classify && rest.autoScope && !rest.ownerAuthored && data.input.active && !plan.cooldown
    ? await linkedIssues(rest.body || "") : []
  const input = { ...rest, linkedIssues: issues, code: { head: "source/head", base: "source/base" }, ...await writePatches(files) }
  await save(".review/input.json", input)
  if (plan.discovery) await save(".review/discovery.json", plan.discovery)
  return plan
}
export async function publication(number: number) {
  const handoff = await load<Handoff>(".review/handoff.json")
  if (handoff.plan.snapshot.number !== number) throw Error("Review artifact belongs to a different PR")
  const current = await snapshot(number, handoff.plan.snapshot.context)
  const rejection = handoff.rejection || invalidation(handoff.validated, current) ||
    (addedReplies(handoff.validated, current).some(meaningful)
      ? "New discussion arrived after validation; a fresh review is needed." : undefined)
  return { handoff, current, rejection }
}
