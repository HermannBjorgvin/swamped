import { Annotation, END, START, StateGraph } from "@langchain/langgraph"
import { validatedModel, ModelFailure } from "./claude.ts"
import { snapshot, maintainer } from "./github.ts"
import { prepare, save, type Plan, type Handoff } from "./runtime.ts"
import { selectSuggestions, type Suggestions } from "./triage.ts"
import { proposal, proposalQuestions, reconcile, waitingOn, type Intake } from "./intake.ts"
import { decisions, applyReplies, requestsReview, type Decisions } from "./replies.ts"
import { assessment, type Assessment } from "./verdict.ts"
import { addedReplies, meaningful, invalidation, type Snapshot } from "./freshness.ts"
import type { Failure, ModelStage } from "./failure.ts"
import type { Trigger } from "./policy.ts"

const State = Annotation.Root({
  number: Annotation<number>(), trigger: Annotation<Trigger>(), plan: Annotation<Plan>(),
  replies: Annotation<Decisions>(), reviewNeeded: Annotation<boolean>(),
  suggestions: Annotation<Suggestions | undefined>(),
  questions: Annotation<Pick<Intake, "feature" | "split" | "includes" | "highlights">>(),
  scope: Annotation<Intake | undefined>(), review: Annotation<Assessment | null>(),
  validated: Annotation<Snapshot>(), rejection: Annotation<string | undefined>(),
  failure: Annotation<Failure | undefined>(), handoff: Annotation<Handoff>(),
})

// Expected model failures become safe diagnostics. API and programming failures
// propagate to the workflow's fallback notifier.
async function model<T>(stage: ModelStage, accept: (value: unknown) => T): Promise<T | { failure: Failure }> {
  try { return await validatedModel(stage, accept) }
  catch (error) {
    if (error instanceof ModelFailure) return { failure: error.failure }
    throw error
  }
}

export const graph = new StateGraph(State)
  .addNode("load", async ({ number, trigger }) => {
    const plan = await prepare(number, trigger)
    return { plan, replies: [], reviewNeeded: false, review: null, failure: plan.cooldown }
  })
  .addNode("interpret_replies", async ({ plan }) => model("triage", value => ({
    replies: decisions(value, plan.pendingReplies),
  })))
  .addNode("choose_work", ({ plan, replies }) => ({ reviewNeeded: plan.forceReview ||
    replies.some(r => r.intent === "review") || plan.pendingReplies.some(r => r.state === "CHANGES_REQUESTED" ||
      requestsReview(r, maintainer, plan.prior)) }))
  .addNode("assess_scope", async ({ plan }) => model("intake", value => {
    const scope = proposal.parse(value)
    return { questions: proposalQuestions(scope), suggestions: selectSuggestions(plan.discovery, scope.discovery) }
  }))
  .addNode("apply_decisions", async ({ plan, questions, replies }) => {
    const scope = questions || plan.prior
    if (!scope) throw Error("Missing intake assessment")
    const { input, context, intake } = plan.snapshot
    const state = reconcile(input.sha, context.base, scope, plan.prior,
      context.ownerAuthored, context.featurePreapproved, questions ? context.autoScope : plan.prior?.autoScope)
    const decided = applyReplies(state, plan.prior, replies, plan.pendingReplies,
      maintainer, context.author, plan.prior?.questionAt || intake?.created_at)
    await save(".review/scope-decision.json", decided)
    return { scope: decided }
  })
  .addNode("review_code", async () => model("claude", value => ({ review: assessment.parse(value) })))
  .addNode("validate", async ({ number, plan }) => {
    const validated = await snapshot(number, plan.snapshot.context)
    const late = addedReplies(plan.snapshot, validated).filter(meaningful)
    await save(".review/late-replies.json", { title: validated.context.title, intake: plan.prior, replies: late })
    return { validated, rejection: invalidation(plan.snapshot, validated) }
  })
  .addNode("check_late_replies", async ({ plan, validated }) => {
    const late = addedReplies(plan.snapshot, validated).filter(meaningful)
    return model("late", value => {
      const parsed = decisions(value, late)
      return { rejection: parsed.some(r => r.intent === "review") || late.some(r => r.state === "CHANGES_REQUESTED")
        ? "New review input or a maintainer decision arrived during analysis." : undefined }
    })
  })
  .addNode("finish", async ({ plan, validated, scope, review, rejection, failure, suggestions }) => {
    const handoff: Handoff = { plan, validated, scope, review, rejection, failure, suggestions, reuse: !scope }
    await save(".review/handoff.json", handoff)
    return { handoff }
  })
  .addEdge(START, "load")
  .addConditionalEdges("load", ({ plan }) => {
    if (!plan.snapshot.input.active) return END
    if (plan.cooldown || plan.snapshot.input.gaps.length) return "validate"
    return plan.pendingReplies.length ? "interpret_replies" : "choose_work"
  }, [END, "validate", "interpret_replies", "choose_work"])
  .addConditionalEdges("interpret_replies", ({ failure }) => failure ? "validate" : "choose_work", ["validate", "choose_work"])
  .addConditionalEdges("choose_work", ({ plan, reviewNeeded }) => {
    if (!reviewNeeded) return "validate"
    return plan.classify ? "assess_scope" : "apply_decisions"
  }, ["validate", "assess_scope", "apply_decisions"])
  .addConditionalEdges("assess_scope", ({ failure }) => failure ? "validate" : "apply_decisions", ["validate", "apply_decisions"])
  .addConditionalEdges("apply_decisions", ({ scope }) => waitingOn(scope!) === "ready" ? "review_code" : "validate", ["review_code", "validate"])
  .addEdge("review_code", "validate")
  .addConditionalEdges("validate", ({ failure, rejection, plan, validated }) =>
    !failure && !rejection && !plan.snapshot.input.gaps.length && addedReplies(plan.snapshot, validated).some(meaningful) ? "check_late_replies" : "finish",
  ["check_late_replies", "finish"])
  .addEdge("check_late_replies", "finish")
  .addEdge("finish", END)
  .compile()

export async function analyze(number: number, trigger: Trigger) {
  return graph.invoke({ number, trigger })
}
