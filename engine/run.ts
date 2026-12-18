import { excluded, type Trigger } from "./policy.ts"
import { publication, makePlan } from "./runtime.ts"
import { snapshot } from "./github.ts"
import { notify } from "./notify.ts"
import { publish } from "./publish.ts"

const number = Number(process.argv[2])
if (!Number.isSafeInteger(number) || number < 1) throw Error("Usage: node run.ts PR_NUMBER")
const stage = process.env.REVIEW_STAGE || "preview"
const trigger = process.env.REVIEW_TRIGGER || "review"
if (trigger !== "triage-issue" && excluded(number)) throw Error("PR excluded from the review rollout")
if (trigger === "triage-issue" || trigger === "triage-pr") {
  const { standalone } = await import("./standalone.ts")
  await standalone(number, trigger === "triage-pr", stage)
} else await review(trigger)

async function review(trigger: string) {
  if (!["review", "activity", "comment", "sync", "ci"].includes(trigger)) throw Error("Unknown review trigger")
  switch (stage) {
    case "preview": console.log(makePlan(await snapshot(number), trigger as Trigger)); break
    case "analyze": {
      const { analyze } = await import("./graph.ts")
      await analyze(number, trigger as Trigger)
      break
    }
    case "report":
    case "publish": {
      const { handoff, current, rejection } = await publication(number)
      if (!current.input.active) break
      if (rejection) {
        console.log(rejection)
        if (stage === "publish") await notify(number, rejection)
        break
      }
      if (current.input.gaps.length) {
        if (stage === "publish") await notify(number, current.input.gaps.join(" "))
        break
      }
      await publish(handoff, current, stage === "publish")
      break
    }
    default: throw Error("Unknown review stage")
  }
}
