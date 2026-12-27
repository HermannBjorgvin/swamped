import { appendFile, readFile } from "node:fs/promises"
import { api, hasReviewRequest, maintainer, target } from "./github.ts"
import { external } from "./triage.ts"
import { asksForReview, authorInList, excluded, openingCutoff, prInList, type Trigger } from "./policy.ts"

const e = JSON.parse(await readFile(process.env.GITHUB_EVENT_PATH!, "utf8"))
let numbers: number[] = []
let trigger: Trigger | "triage-issue" | "triage-pr" = "review"
let commentId = "0"
let kind = "issue"
const event = process.env.GITHUB_EVENT_NAME
let publish = event !== "workflow_dispatch"
const discover = process.env.SWAMPED_TRIAGE === "true" && e.action === "opened" &&
  external(e.pull_request || e.issue || {})
let wait = event === "workflow_dispatch" ? e.inputs?.quiet === true || e.inputs?.quiet === "true"
  : !(event === "pull_request_target" && e.action === "review_requested")
switch (event) {
  case "workflow_dispatch": {
    const { mode = "preview", pr = "" } = e.inputs ?? {}
    if (e.inputs?.scope !== undefined || !["preview", "publish"].includes(mode))
      throw Error("Manual review requires one PR and preview or publish mode")
    if (!/^[1-9]\d*$/.test(String(pr).trim())) throw Error("A PR number is required")
    publish = mode === "publish"
    numbers = [Number(pr)]
    break
  }
  case "issues":
    if (discover && !e.issue.pull_request) numbers = [e.issue.number]
    trigger = "triage-issue"
    wait = false
    break
  case "pull_request_target":
    numbers = [e.pull_request.number]
    trigger = e.action === "review_requested" ? "review" : e.action === "synchronize" ? "sync" : "activity"
    break
  case "issue_comment":
    if (e.issue.pull_request && e.comment.user.type !== "Bot") numbers = [e.issue.number]
    trigger = "comment"
    commentId = String(e.comment.id)
    break
  case "workflow_run": {
    const run = e.workflow_run
    trigger = "ci"
    numbers = run.pull_requests.map((p: { number: number }) => p.number)
    if (!numbers.length && run.head_repository?.owner?.login && run.head_branch) {
      const head = run.head_repository.owner.login + ":" + run.head_branch
      const matching = await api.paginate(api.rest.pulls.list, {
        ...target,
        state: "open",
        head,
        per_page: 100,
      })
      numbers = matching.filter((p) => p.head.sha === run.head_sha).map((p) => p.number)
    }
    if (run.name === "PR review conversation") {
      const match = /^PR (\d+) (pull_request_review_comment|pull_request_review) (\d+)$/.exec(
        run.display_title,
      )
      if (
        !match ||
        run.path !== ".github/workflows/pr-review-signal.yml" ||
        run.event !== match[2] ||
        run.conclusion !== "success"
      ) {
        numbers = []
        break
      }
      // Only accept a comment hint for a PR independently associated with this run by GitHub.
      numbers = numbers.filter((n) => n === Number(match[1]))
      trigger = "comment"
      kind = match[2] === "pull_request_review" ? "review" : "inline"
      commentId = match[3]
    }
    break
  }
  default:
    throw Error("Unknown event")
}
if (!numbers.every((n) => Number.isSafeInteger(n) && n > 0) || !/^\d+$/.test(commentId))
  throw Error("Invalid event")
// A relay names one PR, but CI runs can be associated with multiple PRs.
// Never fan out or pick an arbitrary PR from an ambiguous association.
numbers = [...new Set(numbers)]
if (numbers.length > 1) throw Error("Workflow run matches multiple PRs; dispatch a review for one PR explicitly")
if (event !== "issues") numbers = numbers.filter(n => !excluded(n))
const cutoff = openingCutoff(process.env.EXCLUDE_PRS_OPENED_BEFORE || "")
const authors = process.env.AUTO_REVIEW_AUTHORS?.trim()
let automatic = process.env.AUTO_REVIEW_ALL_PRS === "true" || prInList(numbers[0], process.env.AUTO_REVIEW_PRS || "")
const checkAuthor = authors && !automatic && event !== "workflow_dispatch"
if (numbers.length && event !== "issues" && (cutoff !== undefined || checkAuthor)) {
  // The relay and CI events lack the author. Share one lookup with the date cutoff.
  const pr = (event === "pull_request_target" ? e.pull_request : event === "issue_comment" ? e.issue : undefined)
    ?? (await api.rest.pulls.get({ ...target, pull_number: numbers[0] })).data
  if (cutoff !== undefined) {
    const opened = Date.parse(pr.created_at)
    if (!Number.isFinite(opened)) throw Error("Missing PR opening timestamp")
    if (opened < cutoff) numbers = []
  }
  if (checkAuthor) automatic = authorInList(pr.user, authors)
}
if (numbers.length && event === "pull_request_target" && discover && (e.pull_request.draft || !automatic)) {
  trigger = "triage-pr"
  wait = false
} else if (numbers.length && event !== "issues" && event !== "workflow_dispatch" && !automatic) {
  const owner = maintainer.toLowerCase()
  if (event === "issue_comment" && e.sender?.type === "User" && e.sender.login.toLowerCase() === owner &&
      e.comment.user.type === "User" && e.comment.user.login.toLowerCase() === owner && asksForReview(e.comment.body)) {
    trigger = "review"
  } else if (!await hasReviewRequest(numbers[0])) {
    numbers = []
  }
}
await appendFile(
  process.env.GITHUB_OUTPUT!,
  `pr=${numbers[0] ?? ""}\ntrigger=${trigger}\nkind=${kind}\ncommentId=${commentId}\npublish=${publish}\nwait=${wait}\n`,
)
