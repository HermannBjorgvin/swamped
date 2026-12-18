import { addLabels, withRelated } from "./triage.ts"
import { api, heading, target, maintainer, isSwampedReview, digest } from "./github.ts"
import { verdict } from "./verdict.ts"
import { maxHighlights, clearIntake, withIntake, sameQuestion, waitingOn, type Intake } from "./intake.ts"
import { checkpoint, readCursor } from "./replies.ts"
import { resolvableThreads, resolutionDenied } from "./threads.ts"
import { clearFailure, failureBlock, failureReason, readFailure } from "./failure.ts"
import { notify } from "./notify.ts"
import type { Handoff } from "./runtime.ts"
import type { Snapshot } from "./freshness.ts"
import { statusLine, readStatus, updateStatus, withBrief, withQuestions, clearQuestions, withFooter } from "./status.ts"

export async function publish(handoff: Handoff, current: Snapshot, canPublish: boolean) {
  const { plan, review, reuse } = handoff
  let scope = handoff.scope
  const data = plan.snapshot
  const { context, previous } = data
  const input = { ...data.input, ci: current.input.ci }
  const number = data.number
  const prior = plan.prior
  let storedScope = scope || prior
  let summaryId = data.summary?.id
  if (storedScope) {
    storedScope = { ...storedScope, questionAt: waitingOn(storedScope) === "ready" ? prior?.questionAt : sameQuestion(prior, storedScope)
      ? prior?.questionAt || data.intake?.created_at || new Date().toISOString()
      : scope ? new Date().toISOString() : storedScope.questionAt }
  }
  const pending = prior && waitingOn(prior) !== "ready"
  async function currentRevision() {
    const { data: pr } = await api.rest.pulls.get({ ...target, pull_number: number })
    return pr.state === "open" && !pr.draft && pr.head.sha === input.sha && pr.base.sha === context.base
  }
  function renderSummary(message: string) {
    if (storedScope) {
      message = withIntake(message, storedScope)
      message = withBrief(message, storedScope.includes || [context.title], storedScope.highlights, storedScope.head !== input.sha)
    }
    message = withRelated(message, previous, handoff.suggestions)
    const replies = readStatus(message) === "Review incomplete" ? [] : current.replies
    const showBanner = process.env.SWAMPED_SHOW_BANNER !== "false"
    return checkpoint(withFooter(message, showBanner), replies, readCursor(previous))
  }
  async function publishSummary(message: string) {
    message = renderSummary(message)
    if (message.length > 65000) throw Error("Review summary exceeds GitHub comment length")
    console.log(message)
    if (!canPublish) return
    if (!(await currentRevision())) return
    if (message !== previous) {
      if (summaryId) await api.rest.issues.updateComment({ ...target, comment_id: summaryId, body: message })
      else {
        const result = await api.rest.issues.createComment({ ...target, issue_number: number, body: message })
        summaryId = result.data.id
      }
    }
    // Save the question identity before posting. A failed post can be retried
    // without creating another status or losing the original reply window.
    if (storedScope && waitingOn(storedScope) !== "ready") {
      const link = await scopeQuestion()
      const linked = renderSummary(withQuestions(message, link ? [link] : []))
      if (linked !== message && await currentRevision())
        await api.rest.issues.updateComment({ ...target, comment_id: summaryId!, body: linked })
    }
  }
  async function scopeQuestion() {
    if (!storedScope || handoff.failure) return undefined
    const gate = waitingOn(storedScope)
    if (gate === "ready" || storedScope[gate === "feature" ? "featureDecision" : "splitDecision"] !== "open") return undefined
    const marker = `<!-- scope-attention:${digest([gate, storedScope[gate], storedScope.base, storedScope.questionAt])} -->`
    const comments = await api.paginate(api.rest.issues.listComments, { ...target, issue_number: number, per_page: 100 })
    const existing = comments.find(c => c.user?.login === "github-actions[bot]" && c.body?.endsWith(marker))
      || (data.intake && data.intake.id !== data.summary?.id && sameQuestion(prior, storedScope) ? data.intake : undefined)
    const recipient = gate === "feature" ? maintainer : context.author
    const body = `@${recipient}, ${storedScope[gate]}\n\n${marker}`
    let id = existing?.id
    if (!id || existing?.body !== body) {
      if (!(await currentRevision())) return undefined
      if (id) await api.rest.issues.updateComment({ ...target, comment_id: id, body })
      else {
        const result = await api.rest.issues.createComment({ ...target, issue_number: number, body })
        id = result.data.id
      }
    }
    const label = gate === "feature" ? "Feature decision" : "PR split question"
    return `[${label} for @${recipient}](https://github.com/${target.owner}/${target.repo}/pull/${number}#issuecomment-${id})`
  }
  function liveStatus(code: string, same: boolean) { return same ? code : "New revision awaiting review" }
  const refresh = async (status?: string, recovered = false) => {
    const body = recovered ? clearQuestions(clearFailure(previous)) : previous
    const assessment = /^Code assessment: (.+)$/m.exec(body)?.[1] || "Awaiting code review"
    const code = ["Contributor follow-up", "Maintainer decision needed"].includes(assessment) ? "Waiting for author" : assessment
    const same = body.includes(`\nReviewed commit: \`${input.sha}\` · base \`${context.base}\`\n`)
    const incomplete = !recovered && (readFailure(body) || readStatus(body) === "Review incomplete")
    const state = incomplete ? "Review incomplete" : status || liveStatus(code, same)
    if (!body) {
      await publishSummary([heading, "", statusLine(state)].join("\n"))
      return
    }
    let message = updateStatus(body, state)
    if (!same && body.includes("Reviewed commit:") && !body.includes("<!-- review-stale -->")) {
      const diagnostic = readFailure(body)
      const historical = clearQuestions(clearIntake(updateStatus(clearFailure(body), code))).replace(/\n<!-- review-replies-v1 [A-Za-z0-9+/=]+ -->$/, "")
      message = [heading, "", statusLine(state), "",
        "The code has changed since the assessment below.", "", "<!-- review-stale -->",
        "<details><summary>Previous assessment</summary>", "", historical, "", "</details>"].join("\n") +
        (diagnostic ? failureBlock(diagnostic.head, diagnostic.base, diagnostic.failure) : "")
    }
    await publishSummary(message)
  }
  function holdStatus(state: Intake) {
    if (waitingOn(state) === "feature") return state.featureDecision === "deferred"
      ? "Feature deferred by maintainer" : "Waiting for a maintainer feature decision"
    return state.splitDecision === "splitting" ? "Waiting for revised scope" : "Waiting for the author's scope decision"
  }
  if (canPublish && handoff.suggestions && await currentRevision())
    await addLabels(number, handoff.suggestions.labels)
  if (!handoff.failure && (reuse || (!scope && pending))) {
    await refresh(pending ? holdStatus(prior) : prior?.reviewDue ? "Awaiting fresh code review" : undefined)
    return
  }
  if (scope) {
    if (scope.head !== input.sha || scope.base !== context.base) throw Error("Intake evaluated a different revision")
    const waiting = waitingOn(scope) !== "ready"
    scope.reviewDue = !waiting && (!!data.intake || !!handoff.failure)
    storedScope = { ...scope, questionAt: storedScope?.questionAt }
    if (waiting && !handoff.failure) {
      await refresh(holdStatus(scope), true)
      return
    }
  }
  if (handoff.failure) {
    // Keep previous findings visible and replies pending. No partial assessment,
    // formal verdict, or thread resolution is published after a model failure.
    const old = clearQuestions(clearFailure(previous)).replace(/\n<!-- review-replies-v1 [A-Za-z0-9+/=]+ -->$/, "")
    const message = old
      ? updateStatus(old, "Review incomplete")
      : [heading, "", statusLine("Review incomplete")].join("\n")
    await publishSummary(message + failureBlock(input.sha, context.base, handoff.failure))
    if (canPublish && !plan.cooldown) await notify(number, failureReason(handoff.failure))
    return
  }
  const checked = new Set(review?.findings.map((f) => f.thread))
  const missing = data.outstanding.filter((o) => !checked.has(o.id))
  const decision = verdict(input, review)
  const code = decision === "Review needed" ? "Review incomplete" : decision
  if (code === "Review incomplete") {
    // An incomplete assessment is a workflow report, never a partial code review.
    const old = clearQuestions(clearFailure(previous)).replace(/\n<!-- review-replies-v1 [A-Za-z0-9+/=]+ -->$/, "")
    await publishSummary(old ? updateStatus(old, code) : [heading, "", statusLine(code)].join("\n"))
    if (canPublish) await notify(number, "The review could not be completed. " +
      (review?.summary || "The reviewer did not return a complete assessment."))
    return
  }
  if (storedScope && review) storedScope.reviewDue = false
  const labels = {
    blocking: "issue (blocking):",
    needs_evidence: "question:",
    preference: "question:",
    nit: "suggestion (non-blocking):",
    highlight: "note:",
    verified: "note:",
    fixed: "note:",
    justified: "note:",
  }
  const inlineComments: { path: string; line: number; side: "RIGHT"; body: string }[] = []
  const actions = new Set<string>()
  const highlights = new Set<string>()
  const verified = new Set<string>()
  for (const f of review?.findings ?? []) {
    const detail = f.detail.replace(/\s+/g, " ").trim()
    const body = `**${labels[f.status]}** ${detail}`
    if (f.status === "highlight") {
      highlights.add(detail)
      continue
    }
    const item = f.path ? `**${labels[f.status]}** \`${f.path}\` — ${detail}` : body
    if (["verified", "fixed", "justified"].includes(f.status)) {
      verified.add(item)
      continue
    }
    const existing = context.threads.some((t) =>
      !t.isResolved && !t.isOutdated && t.comments.nodes.some((c) =>
        c.path === f.path && c.line === f.line &&
        (c.body === body || c.body === f.detail) &&
        ["github-actions", "github-actions[bot]"].includes(c.author?.login || ""),
      ))
    if (existing) continue
    if (!f.thread && onRightSide(context.files.find((file) => file.path === f.path)?.patch || "", f.line)) {
      if (!inlineComments.some((c) => c.body === body && c.path === f.path && c.line === f.line))
        inlineComments.push({ path: f.path, line: f.line, side: "RIGHT", body })
    } else {
      actions.add(item)
    }
  }

  const metadata = [
    ...(scope ? ["Intake checked: `" + scope.head + "` · base `" + scope.base + "`"] : []),
    "Code assessment: " + code,
    "Reviewed commit: `" + input.sha + "` · base `" + context.base + "`",
  ]
  const message = [
    heading,
    "",
    statusLine(liveStatus(code, true)),
    "",
    ...input.gaps,

    `<details><summary>Review details · ${verified.size} verified or resolved</summary>`,
    "",
    ...metadata,
  ].filter((s) => s !== undefined).join("\n")
  const notes = [...highlights]
  const brief = notes.slice(0, maxHighlights)
  const extra = notes.slice(maxHighlights)
  if (storedScope && review) storedScope = { ...storedScope,
    includes: review.includes || storedScope.includes, highlights: brief }
  const checks = [
    ...Array.from(verified, item => "- " + item),
    ...(extra.length ? ["", "**Additional highlights**", "", ...extra.map(item => "- " + item)] : []),
  ].join("\n")
  // Validate the saved state before posting a formal review. Budget the optional
  // details against the final comment, including links, cleanup and hidden state.
  const end = "\n\n</details>"
  let summaryBody = message + end
  if (!storedScope) summaryBody = withBrief(summaryBody, review?.includes || [context.title], brief)
  if (renderSummary(summaryBody).length > 65000) throw Error("Review exceeds GitHub comment length")
  function withDetails(body: string) {
    if (!checks) return body
    let details = checks
    if (renderSummary(body).length + details.length + 2 > 65000) {
      console.log(checks)
      details = "See the workflow log for the full review details."
    }
    return body.replace(end, () => "\n\n" + details + end)
  }
  if (!canPublish) {
    for (const c of inlineComments) console.log(`${c.path}:${c.line} ${c.body}`)
    await publishSummary(withDetails(summaryBody))
    return
  }

  let event: "APPROVE" | "REQUEST_CHANGES" | "COMMENT" = "COMMENT"
  if (context.author !== "github-actions[bot]") {
    if (code === "Recommend merge") event = "APPROVE"
    if (code === "Changes requested") event = "REQUEST_CHANGES"
  }
  const latest = context.reviews.findLast(
    (r) => r.author === "github-actions[bot]" && isSwampedReview(r.body),
  )
  const states = { APPROVE: "APPROVED", REQUEST_CHANGES: "CHANGES_REQUESTED", COMMENT: "COMMENTED" }
  let reviewId = latest?.id
  async function submit(event: keyof typeof states, note = "") {
    const introduction = code === "Recommend merge" ? `@${maintainer} merging recommended 🚀`
      : code === "Waiting for author" ? `@${context.author}`
      : `@${context.author}\n\n${code}.`
    const topLevel = [...Array.from(actions, item => "- " + item), ...missing.map(m => m.text)]
    const body = introduction + (note ? "\n\n" + note : "") + (topLevel.length ? "\n\n" + topLevel.join("\n") : "") +
      `\n\n<!-- swamped-review-v1 base:${context.base} -->`
    const repeated = latest?.state === states[event] && latest.commit === input.sha && latest.body === body
    if (repeated && !inlineComments.length) return
    if (!(await currentRevision())) return
    const result = await api.rest.pulls.createReview({
      ...target,
      pull_number: number,
      commit_id: input.sha,
      event,
      body,
      comments: inlineComments,
    })
    reviewId = result.data.id
  }
  try {
    await submit(event)
  } catch (err) {
    const approvalDisabled = err instanceof Error &&
      /not permitted to (?:create or )?approve pull requests/i.test(err.message)
    if (event !== "APPROVE" || !approvalDisabled) throw err
    await submit("COMMENT", "This bot cannot submit an approving review with the repository’s current settings.")
  }
  if (reviewId) {
    const url = `https://github.com/${target.owner}/${target.repo}/pull/${number}#pullrequestreview-${reviewId}`
    const links = []
    if (review?.findings.some(f => f.status === "needs_evidence" || f.status === "preference")) links.push(`[Review questions for @${context.author}](${url})`)
    summaryBody = withQuestions(summaryBody, links)
    summaryBody = summaryBody.replace("\n\n<details>", `\n\n[View code review](${url})\n\n<details>`)
  }
  const unresolved: string[] = []
  if (review) {
    for (const id of resolvableThreads(current, review)) {
      if (!(await currentRevision())) break
      try {
        await api.graphql(`mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{id isResolved}}}`, { id })
      } catch (error) {
        if (!resolutionDenied(error)) throw error
        const root = current.context.threads.find(t => t.id === id)!.comments.nodes[0]
        const anchor = /^\d+$/.test(root.fullDatabaseId) ? `#discussion_r${root.fullDatabaseId}` : ""
        unresolved.push(`- [Review thread](https://github.com/${target.owner}/${target.repo}/pull/${number}${anchor})`)
        console.warn(`::warning::GitHub denied permission to resolve review thread ${id}; continuing publication.`)
      }
    }
  }
  const cleanup = unresolved.length ? "\n\n**Thread cleanup needs attention**\n\n" +
    "These findings are addressed, but GitHub denied permission to close their threads. They remain open:\n\n" +
    unresolved.join("\n") : ""
  await publishSummary(withDetails(summaryBody + cleanup))
}
function onRightSide(patch: string, targetLine: number) {
  let right = 0
  for (const line of patch.split("\n")) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(line)
    if (hunk) right = Number(hunk[1])
    else if (right && (line.startsWith("+") || line.startsWith(" "))) {
      if (right++ === targetLine) return true
    }
  }
  return false
}
