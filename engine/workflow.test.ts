import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import assert from "node:assert/strict"
import { api, snapshot } from "./github.ts"
import { source } from "./source.ts"
import { load, type Plan, type Handoff } from "./runtime.ts"
import { readCursor, unhandled, type Reply } from "./replies.ts"
import { hasStatusIntake, isIntakeComment, readIntake, type ReplyDecision } from "./intake.ts"
import type { Assessment } from "./verdict.ts"
import type { Trigger } from "./policy.ts"
import { graph } from "./graph.ts"
import { failureBlock, readFailure, type Failure, type ModelStage } from "./failure.ts"
import { claude, ModelFailure } from "./claude.ts"
import { notify } from "./notify.ts"
import { statusFooter } from "./status.ts"

test("review lifecycle against simulated GitHub, without models or external writes", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 10) })
  const originalDir = process.cwd()
  const scratch = await mkdtemp(join(tmpdir(), "review-lifecycle-"))
  const env = { ...process.env }
  const argv = [...process.argv]
  t.after(async () => {
    process.chdir(originalDir)
    for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key]
    Object.assign(process.env, env)
    process.argv = argv
    await rm(scratch, { recursive: true, force: true })
  })
  process.chdir(scratch)
  process.env.GH_TOKEN = "fixture"
  delete process.env.SWAMPED_SHOW_BANNER
  process.env.GITHUB_OUTPUT = join(scratch, "outputs")
  process.argv[2] = "307"
  const owner = "review-owner"
  let sequence = 0, attempt = 0, fetches = 0, writes = 0
  let head = "a".repeat(40), base = "b".repeat(40), author = "author", draft = false, closed = false
  let denyApproval = false, failSummary = false, failScopePing = false
  let resolutionFailure: "" | "forbidden" | "unexpected" = ""
  const labeled: string[] = []
  const deniedThreads = new Set<string>()
  type Comment = { id: number; node_id: string; user: { login: string }; body: string;
    created_at: string; updated_at: string; editor?: string }
  type Review = { id: number; node_id: string; user: { login: string }; body: string;
    commit_id: string; state: string; submitted_at: string }
  type Inline = { id: string; fullDatabaseId: string; body: string; author: { login: string; __typename?: string };
    pullRequestReview?: { body: string };
    path: string; line: number; createdAt: string; updatedAt: string; editor?: string }
  const comments: Comment[] = [], reviews: Review[] = []
  const threads: { id: string; isResolved: boolean; isOutdated: boolean;
    comments: { nodes: Inline[]; pageInfo: { hasNextPage: boolean } } }[] = []
  const time = () => { t.mock.timers.tick(1000); return new Date().toISOString() }
  const add = (body: string, login = "author") => {
    const at = time(), id = ++sequence
    const c: Comment = { id, node_id: `issue-${id}`, user: { login }, body, created_at: at, updated_at: at }
    comments.push(c)
    return c
  }
  const inline = (body: string, login = "author") => {
    const at = time(), id = String(++sequence)
    const c: Inline = { id: `inline-${id}`, fullDatabaseId: id, body,
      author: { login, __typename: login.endsWith("[bot]") ? "Bot" : "User" },
      pullRequestReview: { body: login === "github-actions[bot]" ? reviews.at(-1)?.body || "Widget code review\n" : "" },
      path: "README.md", line: 1, createdAt: at, updatedAt: at }
    threads.push({ id: `thread-${id}`, isResolved: false, isOutdated: false, comments: { nodes: [c], pageInfo: { hasNextPage: false } } })
    return c
  }
  const actor = (login: string) => ({ __typename: login.endsWith("[bot]") ? "Bot" : "User",
    login: login.replace(/\[bot\]$/, "") })
  t.mock.method(source, "read", async () => {
    fetches++
    return { mergeBase: base, files: [{ path: "README.md", status: "added", patch: "@@ -0,0 +1 @@\n+doc", binary: false }] }
  })
  api.hook.wrap("request", async (_request, opts) => {
    const url = api.request.endpoint(opts).url
    let data: unknown
    if (url.endsWith("/graphql")) {
      if (String(opts.query).includes("query ReportedChecks")) {
        data = { data: { repository: { pullRequest: { commits: { nodes: [{ commit: { oid: head, statusCheckRollup: null } }] } } } } }
      } else if (String(opts.query).includes("mutation($id:ID!){resolveReviewThread")) {
        writes++
        const { id } = opts.variables as { id: string }
        if (resolutionFailure && deniedThreads.has(id)) {
          data = { data: { resolveReviewThread: null }, errors: [{
            type: resolutionFailure === "forbidden" ? "FORBIDDEN" : "INTERNAL",
            message: resolutionFailure === "forbidden" ? "Resource not accessible by integration" : "Unexpected resolution failure",
            path: ["resolveReviewThread"],
          }] }
        } else {
          const thread = threads.find(t => t.id === id)!
          thread.isResolved = true
          data = { data: { resolveReviewThread: { thread: { id, isResolved: true } } } }
        }
      } else if (String(opts.query).includes("CommentVersions")) {
        const ids = (opts.variables as { ids: string[] }).ids
        data = { data: { nodes: ids.map(id => {
          const c = comments.find(c => c.node_id === id)
          const r = reviews.find(r => r.node_id === id)
          const i = threads.flatMap(t => t.comments.nodes).find(c => c.id === id)
          if (c) return { id, body: c.body, author: actor(c.user.login), editor: c.editor ? actor(c.editor) : null,
            createdAt: c.created_at, lastEditedAt: c.editor ? c.updated_at : null }
          if (r) return { id, body: r.body, author: actor(r.user.login), editor: null, createdAt: r.submitted_at, lastEditedAt: null }
          if (i) return { id, body: i.body, author: actor(i.author.login), editor: i.editor ? actor(i.editor) : null,
            createdAt: i.createdAt, lastEditedAt: i.editor ? i.updatedAt : null }
          return null
        }) } }
      } else data = { data: { repository: { pullRequest: { reviewThreads: { nodes: structuredClone(threads), pageInfo: { hasNextPage: false } } } } } }
    } else if (opts.method !== "GET") {
      writes++
      if (String(opts.body).startsWith("@") && String(opts.body).includes("<!-- scope-attention:") && failScopePing) {
        failScopePing = false
        throw Error("Temporary scope notification failure")
      }
      if (String(opts.body).startsWith("## Review status") && failSummary) {
        failSummary = false
        throw Error("Temporary summary write failure")
      }
      if (url.endsWith("/labels")) {
        labeled.push(...opts.labels as string[])
        data = []
      } else if (url.endsWith("/reviews")) {
        if (denyApproval && opts.event === "APPROVE") throw Error("GitHub Actions is not permitted to approve pull requests.")
        const id = ++sequence
        const r = { id, node_id: `review-${id}`, body: String(opts.body), user: { login: "github-actions[bot]" },
          state: ({ APPROVE: "APPROVED", REQUEST_CHANGES: "CHANGES_REQUESTED", COMMENT: "COMMENTED" })[String(opts.event)]!,
          commit_id: String(opts.commit_id), submitted_at: time() }
        reviews.push(r)
        for (const c of (opts.comments || []) as { body: string }[]) inline(c.body, "github-actions[bot]")
        data = r
      } else if (opts.method === "PATCH") {
        const c = comments.find(c => c.id === Number(url.split("/").at(-1)))!
        c.body = String(opts.body); c.editor = "github-actions[bot]"; c.updated_at = time()
        data = c
      } else data = add(String(opts.body), "github-actions[bot]")
    } else if (url.includes("/labels?")) data = [{ name: "bug" }]
    else if (url.includes("/search/issues")) data = { items: [] }
    else if (url.includes("/issues?")) data = [
      { number: 307, title: "Repair connection", created_at: time(), user: { login: author, type: "User" } },
      { number: 3, title: "Connection drops", html_url: "https://github.com/example-org/Widget/issues/3" }]
    else if (url.includes("/actions/runs")) data = { total_count: 0, workflow_runs: [] }
    else if (url.includes("/comments")) data = structuredClone(comments)
    else if (url.includes("/reviews")) data = structuredClone(reviews)
    else data = { state: closed ? "closed" : "open", draft, title: "Repair connection", body: "A cohesive repair.",
      head: { sha: head }, base: { sha: base }, user: { login: author, type: "User" } }
    return { url, status: 200, headers: {}, data } as never
  })
  const progress = { intent: "progress", feature: "none", split: "none" } as const
  const request = { ...progress, intent: "review" } as const
  const proposal = { feature: { decision: "proceed" }, split: { decision: "proceed" } }
  const outputs = async () => Object.fromEntries((await readFile(process.env.GITHUB_OUTPUT!, "utf8")).trim().split("\n")
    .map(line => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]))
  const summary = () => {
    const value = comments.find(c => c.body.startsWith("## Review status"))!
    if (!value) return value
    assert.equal(value.body.split(statusFooter).length - 1, 1)
    assert.ok(value.body.replace(/<!--[\s\S]*?-->/g, "").trimEnd().endsWith(statusFooter))
    return value
  }
  const intake = () => comments.find(c => hasStatusIntake(c.body)) || comments.filter(c => isIntakeComment(c.body)).at(-1)!
  const scopePings = () => comments.filter(c => c.body.startsWith("@") && /<!-- scope-attention:/.test(c.body))
  async function cycle(options: {
    failure?: Failure; invalidStage?: ModelStage; invalidOnce?: boolean; trigger?: Trigger; answers?: (reply: Reply) => ReplyDecision; scope?: unknown; preview?: boolean;
    assessment?: (plan: Plan) => Assessment; during?: () => void; late?: (reply: Reply) => ReplyDecision; afterSeal?: () => void
  } = {}) {
    t.mock.timers.tick(1000)
    await writeFile(process.env.GITHUB_OUTPUT!, "")
    process.env.GITHUB_RUN_ID = String(++attempt)
    let plan: Plan
    let normalized = { review: "false" }
    const calls: ModelStage[] = []
    const mock = t.mock.method(claude, "run", async (stage: ModelStage) => {
      calls.push(stage)
      if (options.failure?.stage === stage) throw new ModelFailure(options.failure)
      if (options.invalidStage === stage && (!options.invalidOnce || calls.filter(s => s === stage).length === 1)) return { invalid: true }
      plan = await load<Plan>(".review/plan.json")
      if (stage === "triage") return { replies: plan.pendingReplies.map(r => ({ id: r.id, ...(options.answers?.(r) || progress) })) }
      if (stage === "intake") return options.scope || proposal
      if (stage === "late") {
        const late = await load<{ replies: Reply[] }>(".review/late-replies.json")
        return { replies: late.replies.map(r => ({ id: r.id, ...(options.late?.(r) || progress) })) }
      }
      return options.assessment?.(plan) || {
        complete: true, summary: "Verified the repair.",
        findings: plan.snapshot.input.threads.map(thread => ({ thread, status: "verified", detail: "Concern verified.", path: "", line: 0 })),
      }
    })
    // Change live GitHub after the initial snapshot to exercise late validation.
    let fired = false
    for await (const event of await graph.stream(
      { number: 307, trigger: options.trigger || "review" }, { streamMode: "updates" })) {
      if (!fired && event.load) {
        fired = true
        options.during?.()
      }
      if (event.choose_work) normalized = { review: String(event.choose_work.reviewNeeded) }
    }
    mock.mock.restore()
    plan = await load<Plan>(".review/plan.json")
    options.afterSeal?.()
    process.env.REVIEW_STAGE = options.preview ? "report" : "publish"
    await import(`./run.ts?${++attempt}`)
    return { plan, normalized, calls, handoff: await load<Handoff>(".review/handoff.json") }
  }
  const reset = () => {
    comments.length = reviews.length = threads.length = 0
    head = "a".repeat(40); base = "b".repeat(40); author = "author"
    denyApproval = failSummary = failScopePing = draft = closed = false
    resolutionFailure = ""; deniedThreads.clear()
  }
  await t.test("one Sonnet call suggests links and labels, preview stays read-only, and follow-ups keep one status", async () => {
    reset()
    process.env.SWAMPED_TRIAGE = "true"
    const scope = { ...proposal, discovery: { labels: ["bug"], related: [3] } }
    const before = writes
    const preview = await cycle({ scope, preview: true })
    assert.equal(writes, before)
    assert.deepEqual(preview.calls, ["intake", "claude"])
    assert.deepEqual(preview.handoff.suggestions?.labels, ["bug"])
    const published = await cycle({ scope })
    assert.deepEqual(published.calls, ["intake", "claude"])
    assert.deepEqual(labeled, ["bug"])
    assert.ok(summary().body.includes("### Possibly related"))
    assert.match(summary().body, /Issue #3 — Connection drops/)
    const id = summary().id
    await cycle({ trigger: "ci" })
    await cycle({ trigger: "review" })
    assert.equal(summary().id, id)
    assert.equal(summary().body.split("### Possibly related").length, 2)
    assert.equal(comments.filter(c => c.body.includes("Possibly related")).length, 1)
    delete process.env.SWAMPED_TRIAGE
    reset()
    const disabled = await cycle({ scope })
    assert.equal(disabled.handoff.suggestions, undefined)
    assert.doesNotMatch(summary().body, /Possibly related/)
    reset()
    writes = 0
    fetches = 0
  })
  await t.test("preview has no writes; publication reuses code and repeated verdicts do not duplicate", async () => {
    const before = writes, fetched = fetches
    await cycle({ preview: true })
    assert.equal(writes, before)
    assert.equal(fetches - fetched, 1) // Neither late validation nor publication fetches Git.
    await cycle()
    assert.equal(reviews.length, 1)
    assert.equal(reviews[0].state, "APPROVED")
    assert.equal(reviews[0].body.split("\n\n")[0], "@review-owner merging recommended 🚀")
    assert.doesNotMatch(reviews[0].body, /code review|Reviewed base:|Please review again/)
    assert.match(reviews[0].body, /<!-- swamped-review-v1 base:[a-f0-9]{40} -->$/)
    await cycle()
    assert.equal(reviews.length, 1)
  })
  await t.test("status refresh migrates the text footer in place and respects show_banner", async () => {
    reset()
    await cycle()
    const legacy = "[Swamped: an agentic workflow for solo maintainers](https://github.com/HermannBjorgvin/swamped)"
    const original = summary()
    const id = original.id
    const withImage = original.body
    const image = "https://raw.githubusercontent.com/HermannBjorgvin/swamped/main/assets/reed-bed.svg"
    assert.ok(statusFooter.startsWith("[![Swamped?"))
    assert.ok(statusFooter.endsWith(`](${image})](https://github.com/HermannBjorgvin/swamped)`))
    original.body = withImage.replace(statusFooter, legacy)
    assert.deepEqual((await cycle({ trigger: "ci" })).calls, [])
    assert.equal(summary().body, withImage)
    try {
      process.env.SWAMPED_SHOW_BANNER = "false"
      await cycle({ trigger: "ci" })
      const plain = withImage.replace("\n\n" + statusFooter, "")
      assert.equal(comments[0].body, plain)
      comments[0].body = withImage.replace(statusFooter, legacy)
      await cycle({ trigger: "ci" })
      assert.equal(comments[0].body, plain)
      process.env.SWAMPED_SHOW_BANNER = "true"
      await cycle({ trigger: "ci" })
      assert.equal(summary().body, withImage)
      assert.equal(summary().id, id)
      assert.equal(comments.length, 1)
      assert.equal(reviews.length, 1)
    } finally {
      delete process.env.SWAMPED_SHOW_BANNER
    }
  })
  await t.test("legacy review headings remain readable and a base change gets a fresh review", async () => {
    reset()
    await cycle()
    reviews[0].body = "Widget code review\n\nRecommend merge.\n\nReviewed base: `" + base + "`"
    assert.equal((await snapshot(307)).context.reviews.length, 1)
    await cycle()
    assert.equal(reviews.length, 2)
    await cycle()
    assert.equal(reviews.length, 2)
    base = "d".repeat(40)
    await cycle()
    assert.equal(reviews.length, 3)
    assert.match(reviews.at(-1)!.body, new RegExp("base:" + base))
  })
  await t.test("implementation questions address the author without maintainer pings or duplicate questions", async () => {
    reset()
    const assessment = (plan: Plan): Assessment => ({
      complete: true, summary: "The maintainer must choose the audio scope.",
      findings: (plan.snapshot.input.threads.length ? plan.snapshot.input.threads : [""]).map(thread => ({
        thread, status: "preference", detail: "Apply the audio change to all boards or only this one?",
        path: "README.md", line: 1,
      })),
    })
    await cycle({ assessment })
    assert.equal(reviews.length, 1)
    assert.equal(reviews[0].state, "COMMENTED")
    assert.match(reviews[0].body, /^@author\n/)
    assert.doesNotMatch(reviews[0].body, /@review-owner|Waiting for author|Maintainer decision needed/)
    assert.doesNotMatch(threads[0].comments.nodes[0].body, /maintainer|@review-owner/)
    assert.equal(threads.length, 1)
    await cycle({ assessment })
    assert.equal(reviews.length, 1)
    assert.equal(threads.length, 1)
    await cycle({ trigger: "ci" })
    assert.equal(reviews.length, 1)
    assert.match(summary().body, /Waiting for author/)
    assert.match(summary().body, /Review questions for @author/)
  })
  for (const status of ["blocking", "needs_evidence"] as const) {
    await t.test(`${status} requests address the author once and notify for a changed question`, async () => {
      reset()
      let detail = "Please verify the board on battery power."
      const assessment = (plan: Plan): Assessment => ({
        complete: true, summary: "Author input needed.",
        findings: (plan.snapshot.input.threads.length ? plan.snapshot.input.threads : [""]).map(thread => ({
          thread, status, detail, path: "README.md", line: 1,
        })),
      })
      await cycle({ assessment })
      assert.equal(reviews[0].state, status === "blocking" ? "CHANGES_REQUESTED" : "COMMENTED")
      assert.match(reviews[0].body, /^@author\n\n/)
      assert.doesNotMatch(reviews[0].body, /Waiting for author|Your input is needed|Please (?:answer|address) the following/)
      assert.doesNotMatch(summary().body, new RegExp(detail.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
      assert.doesNotMatch(reviews[0].body, /code review|Reviewed base:|For a follow-up review/)
      assert.match(summary().body, status === "needs_evidence" ? /Waiting for author/ : /Changes requested/)
      assert.doesNotMatch(reviews[0].body, /@review-owner/)
      assert.equal(threads.length, 1)
      assert.doesNotMatch(threads[0].comments.nodes[0].body, /@author/)
      await cycle({ assessment })
      await cycle({ trigger: "ci" })
      assert.equal(reviews.length, 1)
      assert.equal(threads.length, 1)
      assert.doesNotMatch(summary().body, /^@author/m)
      detail = "Please also verify the power button on battery."
      await cycle({ assessment })
      assert.equal(reviews.length, 2)
      assert.ok(reviews[1].body.includes(detail))
    })
  }
  await t.test("status questions and legacy intake accept replies without duplicating mentions", async () => {
    for (const legacy of [false, true]) {
      reset()
      const scope = { feature: { decision: "proceed" }, split: { decision: "ask", question: "Split display work?" } }
      let legacyComment: Comment | undefined
      if (legacy) {
        const state = { head, base, feature: "", split: "Split display work?", featureDecision: "open", splitDecision: "open" }
        legacyComment = add("## Clawdmeter PR intake\n\n@author, Split display work?\n\nPlease reply here.\n\n<!-- intake-v1 " +
          Buffer.from(JSON.stringify(state)).toString("base64") + " -->", "github-actions[bot]")
        await cycle({ trigger: "ci" })
        assert.match(legacyComment.body, /@author, Split display work/)
        assert.doesNotMatch(legacyComment.body, /Please reply/)
      } else await cycle({ scope })
      const question = intake()
      assert.match(question.body, /### Open questions/)
      assert.match(question.body, /PR split question for @author/)
      assert.doesNotMatch(question.body, /Split display work\?/)
      assert.doesNotMatch(question.body, /Please reply/)
      assert.equal(scopePings().length, 1)
      assert.match(scopePings()[0].body, /^@author, Split display work\?/)
      assert.ok(question.body.includes(`#issuecomment-${scopePings()[0].id}`))
      const body = question.body, updated = question.updated_at
      await cycle({ trigger: "ci" })
      assert.equal(intake().id, question.id)
      assert.equal(question.body, body)
      assert.equal(question.updated_at, updated)
      add("These belong together because they fix the same problem.")
      const { plan } = await cycle({ trigger: "comment", scope, answers: () => ({ ...request, split: "keep" }) })
      assert.equal(plan.pendingReplies.length, 1)
      assert.equal(reviews.at(-1)?.state, "APPROVED")
      assert.equal(intake().id, question.id)
      assert.match(intake().body, /Recommend merge/)
      assert.doesNotMatch(intake().body, /Open questions|Scope: approved/)
      assert.doesNotMatch(intake().body, /@author/)
      assert.equal((await snapshot(307)).context.priorIntake?.splitDecision, "keep")
      assert.equal(scopePings().length, 1)
    }
  })
  await t.test("preapproval skips only the feature question and follows the current PR author policy", async () => {
    reset()
    const scope = { ...proposal, feature: { decision: "ask", question: "Want alerts?" } }
    process.env.SKIP_FEATURE_APPROVAL_FOR = "Another, @AUTHOR"
    const reviewed = await cycle({ scope })
    assert.deepEqual(reviewed.calls, ["intake", "claude"])
    assert.equal(reviewed.plan.snapshot.context.ownerAuthored, false)
    assert.equal(scopePings().length, 0)
    assert.equal(readIntake(summary().body).featureDecision, "open")
    assert.equal(readIntake(summary().body).featurePreapproved, true)
    delete process.env.SKIP_FEATURE_APPROVAL_FOR
    await cycle({ trigger: "ci" })
    assert.equal(scopePings().length, 1)
    assert.match(scopePings()[0].body, /^@review-owner, Want alerts/)
    assert.match(summary().body, /Waiting for a maintainer/)
    add("Defer this.", owner)
    await cycle({ trigger: "comment", answers: () => ({ ...request, feature: "defer" }) })
    process.env.SKIP_FEATURE_APPROVAL_FOR = "author"
    const held = await cycle()
    assert.ok(!held.calls.includes("claude"))
    assert.match(summary().body, /Feature deferred by maintainer/)
    delete process.env.SKIP_FEATURE_APPROVAL_FOR
  })
  await t.test("a newly preapproved author still answers the split question before code review", async () => {
    reset()
    const scope = { feature: { decision: "ask", question: "Want alerts?" },
      split: { decision: "ask", question: "Split the display work?" } }
    await cycle({ scope })
    assert.match(scopePings()[0].body, /^@review-owner,/)
    process.env.SKIP_FEATURE_APPROVAL_FOR = "author"
    const split = await cycle({ trigger: "ci" })
    assert.ok(!split.calls.includes("claude"))
    assert.equal(scopePings().length, 2)
    assert.match(scopePings()[1].body, /^@author, Split the display work/)
    add("Keep these together.")
    const reviewed = await cycle({ trigger: "comment", answers: () => ({ ...request, split: "keep" }) })
    assert.deepEqual(reviewed.calls, ["triage", "claude"])
    assert.equal(reviews.length, 1)
    delete process.env.SKIP_FEATURE_APPROVAL_FOR
  })
  await t.test("feature holds edit one status; a new actionable scope pings only once", async () => {
    reset()
    const scope = { feature: { decision: "ask", question: "Want notifications?" }, split: { decision: "proceed" } }
    await cycle({ scope })
    const id = summary().id
    assert.equal(comments.length, 2)
    assert.equal(scopePings().length, 1)
    add("Put this on hold.", owner)
    await cycle({ trigger: "comment", answers: () => ({ ...request, feature: "defer" }) })
    assert.equal(summary().id, id)
    assert.match(summary().body, /Feature deferred by maintainer/)
    assert.equal(scopePings().length, 1)
    head = "c".repeat(40)
    const changed = { feature: { decision: "ask", question: "Want desktop alerts instead?" }, split: { decision: "proceed" } }
    await cycle({ trigger: "sync", scope: changed })
    assert.equal(summary().id, id)
    assert.match(scopePings().at(-1)!.body, /Want desktop alerts instead/)
    assert.match(summary().body, /Feature decision for @review-owner/)
    assert.doesNotMatch(summary().body, /Want notifications/)
    assert.equal(scopePings().length, 2)
    await cycle({ trigger: "ci" })
    await cycle({ trigger: "sync", scope: changed })
    assert.equal(scopePings().length, 2)
    assert.equal(comments.filter(c => c.body.startsWith("## Review status")).length, 1)
    assert.equal(comments.filter(c => isIntakeComment(c.body)).length, 0)
  })
  await t.test("a replaced question does not inherit the status comment's older reply window", async () => {
    reset()
    await cycle({ scope: { feature: { decision: "ask", question: "Want email?" }, split: { decision: "proceed" } } })
    const oldReply = add("Approved.", owner)
    head = "c".repeat(40)
    await cycle({ trigger: "sync", scope: { feature: { decision: "ask", question: "Want desktop alerts?" }, split: { decision: "proceed" } },
      answers: () => ({ ...request, feature: "accept" }) })
    assert.equal(readIntake(summary().body).featureDecision, "open")
    assert.ok(Date.parse(readIntake(summary().body).questionAt!) > Date.parse(oldReply.created_at))
    assert.equal(reviews.length, 0)
  })
  await t.test("feature approval moves to the author split question with one new notification", async () => {
    reset()
    const scope = { feature: { decision: "ask", question: "Want alerts?" }, split: { decision: "ask", question: "Split display work?" } }
    await cycle({ scope })
    const id = summary().id
    add("Approved.", owner)
    await cycle({ trigger: "comment", answers: () => ({ ...request, feature: "accept" }) })
    assert.equal(summary().id, id)
    assert.match(summary().body, /Waiting for the author's scope decision/)
    assert.doesNotMatch(summary().body, /Want alerts/)
    assert.equal(scopePings().length, 2)
    assert.match(scopePings()[1].body, /^@author,/)
    await cycle({ trigger: "ci" })
    assert.equal(scopePings().length, 2)
  })
  await t.test("a failed scope notification is recovered without another status comment", async () => {
    reset()
    failScopePing = true
    await assert.rejects(cycle({ scope: { feature: { decision: "ask", question: "Want alerts?" }, split: { decision: "proceed" } } }),
      /Temporary scope notification failure/)
    const id = summary().id
    assert.equal(scopePings().length, 0)
    await cycle({ trigger: "ci" })
    assert.equal(summary().id, id)
    assert.equal(scopePings().length, 1)
    await cycle({ trigger: "ci" })
    assert.equal(scopePings().length, 1)
    assert.equal(comments.length, 2)
  })
  await t.test("the brief links questions and keeps findings in their review location", async () => {
    reset()
    const detail = "Please confirm notifications survive restarting the app."
    await cycle({ assessment: () => ({ complete: true, summary: detail,
      includes: ["Desktop task notifications.", "A setting to disable notifications."], findings: [
        { thread: "", status: "needs_evidence", detail, path: "", line: 0 },
        { thread: "", status: "highlight", detail: "The setting applies to all connected boards.", path: "", line: 0 },
      ] }) })
    const body = summary().body
    assert.match(body, /^## Review status\n/)
    assert.match(body, /### Includes\n\n- Desktop task notifications/)
    assert.match(body, /### Worth noting\n\n- The setting applies to all connected boards/)
    assert.match(body, /### Open questions\n\n- \[Review questions for @author\]/)
    assert.ok(body.includes(`#pullrequestreview-${reviews[0].id}`))
    assert.ok(reviews[0].body.includes(detail))
    assert.ok(!body.includes(detail))
    assert.doesNotMatch(body, /Current CI|Status:|PR scope/)
    const saved = await snapshot(307)
    assert.equal(saved.outstanding.length, 1)
    assert.ok(saved.input.threads.includes(saved.outstanding[0].id))
    await cycle({ assessment: plan => ({ complete: true, summary: "Verified the result.", includes: ["Desktop task notifications."],
      findings: plan.snapshot.input.threads.map(thread => ({ thread, status: "fixed", detail: "Restart evidence checked.", path: "", line: 0 })) }) })
    assert.match(summary().body, /✅ \*\*Recommend merge\*\*/)
    assert.doesNotMatch(summary().body, /Open questions/)
    assert.equal((await snapshot(307)).outstanding.length, 0)
  })
  await t.test("long review highlights survive publication and CI refresh without a duplicate review", async () => {
    reset()
    const notes = [319, 304, 800, 301].map((length, i) => ("Trade-off " + i).padEnd(length, "x"))
    const assessment = (): Assessment => ({ complete: true, summary: "Verified.",
      findings: [...notes, notes[0]].map(detail => ({ thread: "", status: "highlight", detail, path: "", line: 0 })) })
    await cycle({ assessment })
    const first = summary()
    assert.equal(reviews[0].state, "APPROVED")
    assert.deepEqual(readIntake(first.body).highlights, notes.slice(0, 3))
    assert.ok(first.body.split("<details>")[1].includes(notes[3]))
    const refreshed = await cycle({ trigger: "ci" })
    assert.deepEqual(refreshed.calls, [])
    assert.equal(summary().id, first.id)
    for (const note of notes) assert.equal(summary().body.split(note).length, 2)
    assert.equal(reviews.length, 1)
  })
  await t.test("large verification details yield room to the encoded status and review link", async () => {
    reset()
    const highlight = "An important trade-off.".padEnd(800, "x")
    await cycle({ assessment: () => ({ complete: true, summary: "Verified.",
      findings: [
        { thread: "", status: "highlight", detail: highlight, path: "", line: 0 },
        ...Array.from({ length: 78 }, (_, i) => ({ thread: "", status: "verified" as const,
          detail: ("Check " + i).padEnd(800, "x"), path: "", line: 0 })),
      ] }) })
    assert.match(summary().body, /See the workflow log/)
    assert.ok(summary().body.includes(highlight))
    assert.ok(summary().body.includes("#pullrequestreview-" + reviews[0].id))
    assert.ok(summary().body.length <= 65000)
  })
  await t.test("legacy project headings and CI snapshots migrate in place", async () => {
    reset()
    const old = add(`## Widget PR review\n\nStatus: Recommend merge\n\nCurrent CI: passed\n\nCode assessment: Recommend merge\nReviewed commit: \`${head}\` · base \`${base}\`\n`, "github-actions[bot]")
    await cycle({ trigger: "ci" })
    assert.equal(summary().id, old.id)
    assert.equal(comments.length, 1)
    assert.match(summary().body, /✅ \*\*Recommend merge\*\*/)
    assert.doesNotMatch(summary().body, /Widget PR review|Current CI/)
  })
  await t.test("missed owner approval and author's inline scope answer recover together on a push", async () => {
    reset()
    const scope = { feature: { decision: "ask", question: "Want notifications?" }, split: { decision: "ask", question: "Split the display work?" } }
    await cycle({ scope })
    assert.equal(reviews.length, 0)
    const approval = add("Approved.", owner)
    const keep = inline("Keep these together.")
    const { plan } = await cycle({ trigger: "sync", scope, answers: r => r.id === approval.node_id
      ? { ...request, feature: "accept" } : r.id === keep.id ? { ...request, split: "keep" } : progress })
    assert.equal(plan.pendingReplies.length, 2)
    assert.equal(reviews.at(-1)?.state, "APPROVED")
    assert.equal((await snapshot(307)).context.priorIntake?.reviewDue, false)
    const duplicate = await cycle({ trigger: "comment" })
    assert.equal(duplicate.plan.pendingReplies.length, 0)
    assert.equal(duplicate.normalized.review, "false")
  })
  await t.test("feature permission, combined decisions and edits preserve authenticated identities", async () => {
    reset()
    const scope = { feature: { decision: "ask", question: "Want notifications?" }, split: { decision: "ask", question: "Split display?" } }
    await cycle({ scope })
    add("Approved, keep together.")
    const both = { ...request, feature: "accept", split: "keep" } as const
    await cycle({ trigger: "comment", scope, answers: () => both })
    assert.equal(reviews.length, 0)
    const forged = add("Approved.", owner)
    forged.editor = "someone-else"
    await cycle({ trigger: "comment", scope, answers: () => both })
    assert.equal(reviews.length, 0)
    add("Approved, no split.", owner)
    await cycle({ trigger: "comment", scope, answers: () => both })
    assert.equal(reviews.at(-1)?.state, "APPROVED")
    const edit = add("Working on it.", owner)
    await cycle({ trigger: "comment" })
    edit.body = "Actually hold this feature."; edit.editor = owner; edit.updated_at = time()
    await cycle({ trigger: "comment", scope, answers: () => ({ ...request, feature: "defer" }) })
    assert.equal((await snapshot(307)).context.priorIntake?.featureDecision, "deferred")
  })
  await t.test("a maintainer request quoting the question advances review silently without approving it", async () => {
    reset()
    const scope = { ...proposal, feature: { decision: "ask", question: "Want multiple computers?" } }
    await cycle({ scope })
    const quoted = scopePings()[0].body.split("\n").map(line => "> " + line).join("\n")
    add(quoted + "\n\nStart review plz plz", owner)
    // Even if the classifier missed the intent, an authenticated request is sufficient.
    const reviewed = await cycle({ trigger: "comment" })
    assert.deepEqual(reviewed.calls, ["triage", "claude"])
    assert.equal(readIntake(summary().body).featureDecision, "open")
    assert.equal(readIntake(summary().body).reviewRequested, true)
    assert.doesNotMatch(summary().body, /Open questions/)
    assert.equal(comments.length, 3)
    assert.deepEqual((await cycle({ trigger: "ci" })).calls, [])
    assert.equal(reviews.length, 1)
  })
  await t.test("automatic scope revisits a cached gate once, keeps the split and honors explicit deferrals", async () => {
    reset()
    const scope = { feature: { decision: "ask", question: "Want alerts?" },
      split: { decision: "ask", question: "Split the display work?" } }
    await cycle({ scope })
    process.env.SWAMPED_AUTO_SCOPE = "true"
    try {
      const refreshed = await cycle({ trigger: "ci" })
      assert.deepEqual(refreshed.calls, ["intake"])
      assert.equal((await load<{autoScope: boolean}>(".review/input.json")).autoScope, true)
      assert.match(scopePings().at(-1)!.body, /^@author, Split/)
      assert.deepEqual((await cycle({ trigger: "ci" })).calls, [])
      add("Keep together")
      await cycle({ trigger: "comment", answers: () => ({ ...request, split: "keep" }) })
      assert.equal(reviews.length, 1)
      reset()
      await cycle({ scope })
      assert.match(scopePings()[0].body, /^@review-owner, Want alerts/)
      add("Please defer", owner)
      await cycle({ trigger: "comment", answers: () => ({ ...request, feature: "defer" }) })
      base = "f".repeat(40)
      await cycle()
      assert.match(summary().body, /Feature deferred by maintainer/)
      assert.equal(reviews.length, 0)
    } finally { delete process.env.SWAMPED_AUTO_SCOPE }
  })
  await t.test("a generic review request retries but does not bypass an intake hold", async () => {
    reset()
    const scope = { feature: { decision: "ask", question: "Want notifications?" }, split: { decision: "proceed" } }
    await cycle({ scope })
    add("Please review again.")
    await cycle({ trigger: "comment", scope, answers: () => request })
    assert.equal(reviews.length, 0)
    assert.equal(readIntake(intake().body).feature, "Want notifications?")
  })
  await t.test("late chatter is accepted, while changed code and substantive late replies notify", async () => {
    reset()
    await cycle({ during: () => add("I will check back tomorrow."), late: () => progress })
    assert.equal(reviews.length, 1)
    assert.equal(unhandled((await snapshot(307)).replies, readCursor(summary().body)).length, 0)
    const before = reviews.length
    await cycle({ during: () => { head = "c".repeat(40) } })
    assert.equal(reviews.length, before)
    assert.ok(comments.some(c => c.body.includes("head or base commit changed")))
    await cycle({ during: () => add("Actually, hold the feature.", owner), late: () => ({ ...request, feature: "defer" }) })
    assert.equal(reviews.length, before)
    assert.ok(comments.some(c => c.body.includes("New review input")))
    await cycle({ afterSeal: () => add("There is another crash to check.") })
    assert.equal(reviews.length, before)
    assert.ok(comments.some(c => c.body.includes("after validation")))
  })
  await t.test("an invalid or failed code review stops after one attempt", async () => {
    for (const failure of [undefined, { version: 1, stage: "claude", category: "service" } as const]) {
      reset()
      const result = await cycle({ failure, invalidStage: "claude", invalidOnce: true })
      assert.deepEqual(result.calls, ["intake", "claude"])
      assert.equal(result.handoff.failure?.attempts, 1)
      assert.match(summary().body, /Review incomplete/)
      assert.equal(reviews.length, 0)
    }
  })
  await t.test("incomplete reviews retain due state, notify once, and a plain request recovers", async () => {
    reset()
    const scope = { feature: { decision: "ask", question: "Want notifications?" }, split: { decision: "proceed" } }
    await cycle({ scope })
    add("Approved.", owner)
    await cycle({ trigger: "comment", scope, answers: () => ({ ...request, feature: "accept" }),
      assessment: () => ({ complete: false, summary: "Firmware coverage is incomplete.", findings: [] }) })
    assert.equal((await snapshot(307)).context.priorIntake?.reviewDue, true)
    assert.match(summary().body, /Review incomplete/)
    assert.ok(comments.some(c => c.body.includes("Firmware coverage") && !c.body.includes("@")))
    assert.equal(reviews.length, 0)
    assert.equal(threads.length, 0)
    const count = comments.length
    await notify(307, "Repeated notification")
    assert.equal(comments.length, count)
    add("Please review again.")
    await cycle({ trigger: "comment", scope, answers: r => r.login === owner ? { ...request, feature: "accept" } : request })
    assert.equal(reviews.at(-1)?.state, "APPROVED")
    assert.equal((await snapshot(307)).context.priorIntake?.reviewDue, false)
  })
  await t.test("incomplete follow-up preserves history without publishing partial findings or pinging anyone", async () => {
    reset()
    await cycle()
    const priorReview = reviews[0].body
    head = "e".repeat(40)
    await cycle({ trigger: "review", assessment: () => ({ complete: false, summary: "The binary asset could not be inspected.",
      findings: [{ thread: "", status: "blocking", detail: "Partial finding must not be posted.", path: "README.md", line: 1 }] }) })
    assert.equal(reviews.length, 1)
    assert.equal(reviews[0].body, priorReview)
    assert.equal(threads.length, 0)
    assert.match(summary().body, /Review incomplete/)
    const reports = comments.filter(c => c.body.includes("<!-- review-attention:"))
    assert.equal(reports.length, 1)
    assert.doesNotMatch(reports[0].body, /@author|@review-owner/)
    assert.doesNotMatch(comments.map(c => c.body).join("\n"), /Partial finding must not be posted/)
    await cycle({ trigger: "ci" })
    assert.match(summary().body, /Review incomplete/)
    assert.equal(reviews.length, 1)
    assert.equal(comments.filter(c => c.body.includes("<!-- review-attention:")).length, 1)
    await cycle()
    assert.equal(reviews.at(-1)!.state, "APPROVED")
  })
  await t.test("publication failures do not acknowledge replies and explicit retries recover", async () => {
    reset()
    add("Please review again.")
    failSummary = true
    await assert.rejects(cycle({ trigger: "comment", answers: () => request }), /Temporary summary/)
    assert.equal(reviews.length, 1)
    assert.equal(comments.some(c => c.body.startsWith("## Review status")), false)
    await cycle({ trigger: "comment", answers: () => request })
    assert.equal(reviews.length, 1)
    assert.ok(readCursor(summary().body))
  })
  await t.test("denied thread cleanup preserves publication, checkpoints and retry deduplication", async () => {
    reset()
    const scope = { feature: { decision: "ask", question: "Want notifications?" }, split: { decision: "proceed" } }
    await cycle({ scope })
    add("Approved.", owner)
    const legacy = inline("Earlier finding", "claude[bot]")
    inline("Our finding", "github-actions[bot]")
    inline("Human finding", "maintainer")
    deniedThreads.add(threads[0].id)
    resolutionFailure = "forbidden"
    const assessment = (plan: Plan): Assessment => ({ complete: true, summary: "All findings addressed.",
      findings: plan.snapshot.input.threads.map(thread => ({ thread, status: "fixed", detail: "Verified fix.", path: "", line: 0 })) })
    await cycle({ scope, answers: () => ({ ...request, feature: "accept" }), assessment })
    assert.equal(reviews.length, 1)
    assert.equal(reviews[0].state, "APPROVED")
    assert.deepEqual(threads.map(t => t.isResolved), [false, true, false])
    assert.match(summary().body, /Recommend merge/)
    assert.match(summary().body, /Thread cleanup needs attention/)
    assert.ok(summary().body.includes(`#discussion_r${legacy.fullDatabaseId}`))
    const current = await snapshot(307)
    assert.equal(unhandled(current.replies, readCursor(current.previous)).length, 0)
    assert.equal(current.context.priorIntake?.reviewDue, false)
    resolutionFailure = ""
    await cycle({ assessment })
    assert.equal(reviews.length, 1)
    assert.deepEqual(threads.map(t => t.isResolved), [true, true, false])
    assert.doesNotMatch(summary().body, /Thread cleanup needs attention/)
  })
  await t.test("unexpected thread-resolution errors remain visible failures", async () => {
    reset()
    inline("Earlier finding", "claude[bot]")
    deniedThreads.add(threads[0].id)
    resolutionFailure = "unexpected"
    await assert.rejects(cycle({ assessment: plan => ({ complete: true, summary: "Verified.",
      findings: plan.snapshot.input.threads.map(thread => ({ thread, status: "fixed", detail: "Verified fix.", path: "", line: 0 })) }) }),
      /Unexpected resolution failure/)
    assert.equal(reviews.length, 1)
    assert.equal(summary(), undefined)
    assert.equal(threads[0].isResolved, false)
  })
  await t.test("missing historical findings cannot approve; denied approvals fall back to comments", async () => {
    reset()
    inline("Please verify reconnect.")
    await cycle({ assessment: () => ({ complete: true, summary: "Missing a thread.", findings: [] }) })
    assert.equal(reviews.length, 0)
    assert.match(summary().body, /Review incomplete/)
    denyApproval = true
    await cycle()
    assert.equal(reviews.at(-1)?.state, "COMMENTED")
    assert.match(reviews.at(-1)!.body, /@review-owner merging recommended 🚀\n\nThis bot cannot submit an approving review/)
    assert.doesNotMatch(reviews.at(-1)!.body, /GitHub Actions approval|CI|workflow runs/)
  })
  await t.test("pushes refresh an existing assessment without Opus and show it as historical", async () => {
    reset()
    await cycle()
    head = "d".repeat(40)
    const result = await cycle({ trigger: "sync" })
    assert.equal(result.normalized.review, "false")
    assert.equal(reviews.length, 1)
    assert.match(summary().body, /New revision awaiting review/)
    assert.match(summary().body, /<summary>Previous assessment<\/summary>/)
  })
  await t.test("owner authorship clears feature intake but does not clear a split", async () => {
    reset(); author = owner
    await cycle({ scope: { feature: { decision: "ask", question: "Want notifications?" }, split: { decision: "ask", question: "Split display?" } } })
    assert.equal(reviews.length, 0)
    assert.equal((await snapshot(307)).context.priorIntake?.featureDecision, "accepted")
    add("Keep together.", owner)
    await cycle({ trigger: "comment", answers: () => ({ ...request, split: "keep" }) })
    assert.equal(reviews.at(-1)?.state, "APPROVED")
  })
  await t.test("model errors persist intake and pending replies without publishing partial verdicts", async () => {
    reset()
    const scope = { feature: { decision: "ask", question: "Want notifications?" }, split: { decision: "proceed" } }
    await cycle({ scope })
    add("Approved.", owner)
    const failure: Failure = { version: 1, stage: "claude", category: "rate_limit", status: 429,
      resetAt: new Date(Date.now() + 3600_000).toISOString() }
    await cycle({ trigger: "comment", answers: () => ({ ...request, feature: "accept" }), failure })
    assert.equal(reviews.length, 0)
    assert.match(summary().body, /Review incomplete/)
    assert.equal(readFailure(summary().body)?.failure.category, "rate_limit")
    assert.match(summary().body, /Claude rate limit reached/)
    assert.doesNotMatch(summary().body, /embarrassing|No automatic retry|Please review again/)
    assert.equal(comments.filter(c => c.body.includes("Well, this is embarrassing")).length, 1)
    assert.equal((await snapshot(307)).context.priorIntake?.featureDecision, "accepted")
    assert.equal((await snapshot(307)).context.priorIntake?.reviewDue, true)
    assert.equal(unhandled((await snapshot(307)).replies, readCursor(summary().body)).length, 1)
    assert.doesNotMatch(comments.at(-1)!.body, /@author|@review-owner/)
    assert.match(comments.at(-1)!.body, /Claude reported a rate limit/)
    const count = comments.length
    const cooling = await cycle({ trigger: "comment" })
    assert.deepEqual(cooling.calls, [])
    assert.equal(comments.length, count)
    assert.match(summary().body, /Review incomplete/)
    const expired = { ...failure, resetAt: new Date(Date.now() - 1000).toISOString() }
    summary().body = summary().body.replace(/\n<!-- swamped-error -->[\s\S]*?<!-- \/swamped-error -->/,
      failureBlock(head, base, expired))
    const retried = await cycle({ trigger: "ci", answers: () => ({ ...request, feature: "accept" }) })
    assert.deepEqual(retried.calls, ["triage", "claude"])
    assert.equal(reviews.at(-1)?.state, "APPROVED")
    assert.equal(readFailure(summary().body), undefined)
    assert.equal((await snapshot(307)).context.priorIntake?.reviewDue, false)
  })
  for (const stage of ["triage", "intake", "claude", "late"] as const) {
    await t.test(`${stage} invalid output is a recoverable failure, not an approval`, async () => {
      reset()
      if (stage === "triage") add("Please review.")
      const before = writes
      const failed = await cycle({ invalidStage: stage, preview: true,
        during: stage === "late" ? () => add("A new concern.") : undefined })
      assert.equal(writes, before)
      assert.equal(failed.handoff.failure?.category, "invalid_output")
      assert.equal(failed.handoff.failure?.stage, stage)
      assert.equal(failed.handoff.failure?.reason, "schema_validation")
      const attempts = { triage: 4, late: 4, intake: 2, claude: 1 }[stage]
      assert.equal(failed.handoff.failure?.attempts, attempts)
      assert.equal(failed.calls.filter(s => s === stage).length, attempts)
      assert.equal(reviews.length, 0)
    })
  }
  await t.test("a reply-classification retry continues review once without posting a failure", async () => {
    reset()
    add("Tested on battery: the chime, display updates and buttons work. The requested perf counters cannot survive the reset needed to reconnect USB.")
    const result = await cycle({ trigger: "comment", invalidStage: "triage", invalidOnce: true, answers: () => request })
    assert.deepEqual(result.calls, ["triage", "triage", "intake", "claude"])
    assert.equal(result.handoff.failure, undefined)
    assert.equal(reviews.length, 1)
    assert.equal(unhandled((await snapshot(307)).replies, readCursor(summary().body)).length, 0)
    assert.equal(comments.filter(c => c.body.includes("review-attention:")).length, 0)
  })
  await t.test("four invalid reply classifications publish one report and keep the reply pending", async () => {
    reset()
    add("Battery testing is complete.")
    const result = await cycle({ trigger: "comment", invalidStage: "triage" })
    assert.deepEqual(result.calls, ["triage", "triage", "triage", "triage"])
    assert.equal(reviews.length, 0)
    assert.equal(unhandled((await snapshot(307)).replies, readCursor(summary().body)).length, 1)
    assert.match(summary().body, /Invalid reply-classification response/)
    const reports = comments.filter(c => c.body.includes("review-attention:"))
    assert.equal(reports.length, 1)
    assert.match(reports[0].body, /3 automatic retries were attempted/)
    assert.doesNotMatch(reports[0].body, /@/)
  })
  await t.test("a failed follow-up retains old findings and cannot restore a merge status on CI", async () => {
    reset()
    await cycle()
    await cycle({ failure: { version: 1, stage: "claude", category: "authentication" } })
    assert.equal(reviews.length, 1)
    await cycle({ trigger: "ci" })
    assert.match(summary().body, /Review incomplete/)
    assert.equal(reviews.length, 1)
    head = "c".repeat(40)
    await cycle({ trigger: "sync" })
    await cycle({ trigger: "ci" })
    assert.match(summary().body, /Review incomplete/)
    assert.equal(readFailure(summary().body)?.failure.category, "authentication")
    add("Please review again.", owner)
    await cycle({ trigger: "comment", answers: () => request })
    assert.match(summary().body, /Recommend merge/)
    assert.equal(readFailure(summary().body), undefined)
  })
  await t.test("retry ending at an intake gate clears failure and stops quota-driven retries", async () => {
    reset()
    await cycle({ failure: { version: 1, stage: "intake", category: "rate_limit", status: 429,
      resetAt: new Date(Date.now() - 1000).toISOString() } })
    const scope = { feature: { decision: "ask", question: "Want notifications?" }, split: { decision: "proceed" } }
    await cycle({ trigger: "ci", scope })
    assert.equal(readFailure(summary().body), undefined)
    assert.match(summary().body, /Waiting for a maintainer feature decision/)
    assert.doesNotMatch(summary().body, /Well, this is embarrassing/)
    const idle = await cycle({ trigger: "ci" })
    assert.deepEqual(idle.calls, [])
    assert.equal(reviews.length, 0)
  })
  await t.test("closed/draft and missing-input snapshots make no model calls", async () => {
    reset()
    draft = true
    const noCall = t.mock.method(claude, "run", async () => { throw Error("Unexpected model call") })
    try {
      await graph.invoke({ number: 307, trigger: "review" })
      assert.equal(noCall.mock.callCount(), 0)
      assert.equal((await outputs()).active, "false")
      await assert.rejects(readFile(".review/handoff.json"))
      draft = false
      delete process.env.GH_TOKEN
      const incomplete = await graph.invoke({ number: 307, trigger: "review" })
      assert.ok(incomplete.plan.snapshot.input.gaps.length)
      assert.equal(noCall.mock.callCount(), 0)
    } finally {
      process.env.GH_TOKEN = "fixture"
      draft = false
      noCall.mock.restore()
    }
  })
  await t.test("infrastructure notification is safe and deduplicates within a run", async () => {
    reset()
    process.env.PR_NUMBER = "307"
    process.env.GITHUB_RUN_ID = String(++attempt)
    await import(`./notify-run.ts?${++attempt}`)
    const posted = comments.at(-1)!
    assert.doesNotMatch(posted.body, /@author|@review-owner/)
    assert.match(posted.body, /Well, this is embarrassing/)
    assert.match(posted.body, /Please review again/)
    assert.match(posted.body, /Workflow run/)
    assert.match(posted.body, /no specific cause could be confirmed/)
    const count = comments.length
    await import(`./notify-run.ts?${++attempt}`)
    assert.equal(comments.length, count)
    assert.equal(reviews.length, 0)
  })
})
