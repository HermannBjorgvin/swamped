import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import assert from "node:assert/strict"
import { api } from "./github.ts"

test("selects exactly one eligible PR from manual, PR, comment and relay events", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "review-select-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const keys = ["AUTO_REVIEW_AUTHORS", "SKIP_FEATURE_APPROVAL_FOR", "SWAMPED_TRIAGE", "GITHUB_EVENT_PATH", "GITHUB_OUTPUT", "GITHUB_EVENT_NAME", "AUTO_REVIEW_ALL_PRS", "AUTO_REVIEW_PRS", "EXCLUDED_PRS", "EXCLUDE_PRS_OPENED_BEFORE"] as const
  const prior = Object.fromEntries(keys.map(key => [key, process.env[key]]))
  t.after(() => {
    for (const key of keys) {
      if (prior[key] === undefined) delete process.env[key]
      else process.env[key] = prior[key]
    }
  })
  process.env.GITHUB_EVENT_PATH = join(directory, "event.json")
  process.env.GITHUB_OUTPUT = join(directory, "outputs")
  process.env.AUTO_REVIEW_ALL_PRS = "false"
  delete process.env.AUTO_REVIEW_AUTHORS
  process.env.AUTO_REVIEW_PRS = "307"
  process.env.EXCLUDED_PRS = "136,191,242"
  delete process.env.EXCLUDE_PRS_OPENED_BEFORE
  const owner = { login: "Review-Owner", __typename: "User" }
  const external = { login: "author", __typename: "User" }
  const optIn = { author: owner, body: "Please review this PR.", editor: null, lastEditedAt: null }
  let followed = false
  let historyReads = 0
  t.mock.method(api, "graphql", async (_query: string, args: {number: number; after: string | null}) => {
    historyReads++
    const next = args.number === 278 && !args.after
    const nodes = next ? [{ ...optIn, author: external }, { ...optIn, editor: external },
      { ...optIn, author: { ...owner, __typename: "Bot" } }, { ...optIn, body: "> Please review this PR." }]
      : followed && args.number === 278 ? [optIn] : []
    return { repository: { pullRequest: { comments: { nodes, pageInfo: { hasNextPage: next, endCursor: next ? "next" : null } } } } }
  })
  let lookups = 0
  let matching = [{ number: 307, head: { sha: "head" } }]
  t.mock.method(api, "paginate", async (_route: unknown, args: { state: string; head: string }) => {
    lookups++
    assert.equal(args.state, "open")
    assert.equal(args.head, "contributor:fix")
    return matching
  })
  let attempt = 0
  async function select(event: string, payload: unknown) {
    process.env.GITHUB_EVENT_NAME = event
    await writeFile(process.env.GITHUB_EVENT_PATH!, JSON.stringify(payload))
    await writeFile(process.env.GITHUB_OUTPUT!, "")
    await import(("./select.ts?case-" + ++attempt) as string)
    return Object.fromEntries((await readFile(process.env.GITHUB_OUTPUT!, "utf8")).trim().split("\n").map(
      line => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)],
    ))
  }
  const manual = (inputs: Record<string, string | undefined>) => select("workflow_dispatch", { inputs })
  assert.deepEqual(await manual({ pr: "278" }), {
    pr: "278", trigger: "review", kind: "issue", commentId: "0", publish: "false", wait: "false",
  })
  assert.equal((await manual({ pr: "278", mode: "publish" })).publish, "true")
  assert.equal((await manual({ pr: "278", quiet: "true" })).wait, "true")
  assert.equal((await manual({ pr: "278", quiet: "false" })).wait, "false")
  assert.equal(lookups, 0) // Manual dispatch never enumerates the backlog.
  for (const inputs of [{}, { pr: "0" }, { pr: "1e2" }, { pr: "9007199254740992" },
    { pr: "278", mode: "true" }, { scope: "all" }, { scope: "all", pr: "278" },
    { scope: "single", pr: "278" }]) {
    await assert.rejects(manual(inputs))
    assert.equal(await readFile(process.env.GITHUB_OUTPUT!, "utf8"), "")
  }
  await assert.rejects(select("schedule", {}), /Unknown event/)
  const pr = (number: number, action = "opened") => select("pull_request_target", { action, pull_request: { number } })
  assert.equal((await pr(278)).pr, "")
  assert.equal((await pr(307)).pr, "307")
  assert.equal((await pr(307, "synchronize")).trigger, "sync")
  assert.equal((await pr(307, "review_requested")).trigger, "review")
  const maintainer = { type: "User", login: "Review-Owner" }
  const contributor = { type: "User", login: "contributor" }
  const request = (body: string, user = maintainer, sender = user, number = 278, action = "created") =>
    select("issue_comment", { action, sender, issue: { number, pull_request: {} }, comment: { id: 1, body, user } })
  process.env.AUTO_REVIEW_PRS = ""
  for (const body of ["Please review this PR.", "Could you review this?", "Swamped, please review this again!",
    "Can I get a review?", "Start review plz plz", "Posted by an agent with input from me\n\nPlease run another review."]) {
    const selected = await request(body)
    assert.equal(selected.pr, "278")
    assert.equal(selected.trigger, "review")
    assert.equal(selected.publish, "true")
  }
  assert.equal((await request("Please review", maintainer, maintainer, 278, "edited")).pr, "278")
  for (const body of ["Thanks!", "Please don't review this.", "> Please review this.", "`Please review`",
    "They said please review.", "Please review after I fix the tests."]) {
    assert.equal((await request(body)).pr, "")
  }
  assert.equal((await request("Please review", contributor)).pr, "")
  assert.equal((await request("Please review", maintainer, contributor, 278, "edited")).pr, "")
  assert.equal((await request("Please review", contributor, maintainer, 278, "edited")).pr, "")
  assert.equal((await request("Please review", { ...maintainer, type: "Bot" })).pr, "")
  assert.equal((await request("Please review", maintainer, maintainer, 136)).pr, "")
  assert.equal((await pr(278, "synchronize")).pr, "")
  followed = true
  assert.equal((await request("I fixed the concern", contributor)).pr, "278")
  assert.equal((await request("I fixed the concern", contributor)).trigger, "comment")
  assert.equal((await pr(278, "synchronize")).trigger, "sync")
  assert.equal((await pr(278, "synchronize")).pr, "278")
  assert.equal((await pr(279, "synchronize")).pr, "")
  const followedRun = { name: "Desktop", pull_requests: [{ number: 278 }] }
  assert.equal((await select("workflow_run", { workflow_run: followedRun })).pr, "278")
  const followedRelay = { ...followedRun, name: "PR review conversation", display_title: "PR 278 pull_request_review_comment 123",
    path: ".github/workflows/pr-review-signal.yml", event: "pull_request_review_comment", conclusion: "success" }
  assert.equal((await select("workflow_run", { workflow_run: followedRelay })).pr, "278")
  assert.equal((await select("workflow_run", { workflow_run: followedRelay })).trigger, "comment")

  let opening = "2024-02-28T23:59:59Z"
  let openingReads = 0
  t.mock.method(api.rest.pulls, "get", async () => {
    openingReads++
    return { data: { created_at: opening, user: contributor } }
  })
  const opened = () => select("pull_request_target", { action: "reopened", pull_request: { number: 278, created_at: opening } })
  const askOn = () => select("issue_comment", { sender: maintainer, issue: { number: 278, created_at: opening, pull_request: {} },
    comment: { id: 1, body: "Please review", user: maintainer } })
  const reads = historyReads
  process.env.EXCLUDE_PRS_OPENED_BEFORE = "2024-02-29"
  assert.equal((await opened()).pr, "")
  assert.equal((await askOn()).pr, "")
  assert.equal(openingReads, 0)
  assert.equal((await manual({ pr: "278" })).pr, "")
  assert.equal((await manual({ pr: "278", mode: "publish" })).pr, "")
  assert.equal((await select("workflow_run", { workflow_run: followedRelay })).pr, "")
  assert.equal(historyReads, reads)
  opening = "2024-02-29T00:00:00Z"
  assert.equal((await opened()).pr, "278")
  assert.equal((await manual({ pr: "278" })).pr, "278")
  process.env.EXCLUDE_PRS_OPENED_BEFORE = "2099-01-01"
  assert.equal((await opened()).pr, "")
  process.env.EXCLUDE_PRS_OPENED_BEFORE = "2000-01-01"
  assert.equal((await opened()).pr, "278")
  for (const invalid of ["2023-02-29", "2027-13-01", "tomorrow", "2026-12-09T00:00Z"]) {
    process.env.EXCLUDE_PRS_OPENED_BEFORE = invalid
    await assert.rejects(opened(), /valid YYYY-MM-DD/)
  }
  delete process.env.EXCLUDE_PRS_OPENED_BEFORE
  followed = false
  process.env.AUTO_REVIEW_PRS = "307"
  process.env.AUTO_REVIEW_ALL_PRS = "true"
  assert.equal((await pr(278)).pr, "278")
  for (const number of [136, 191, 242]) {
    assert.equal((await pr(number)).pr, "")
    assert.equal((await manual({ pr: String(number), mode: "publish" })).pr, "")
  }
  const comment = { id: 123, user: { type: "User" } }
  assert.equal((await select("issue_comment", { issue: { number: 278, pull_request: {} }, comment })).commentId, "123")
  assert.equal((await select("issue_comment", { issue: { number: 278 }, comment })).pr, "")
  assert.equal((await select("issue_comment", { issue: { number: 278, pull_request: {} },
    comment: { ...comment, user: { type: "Bot" } } })).pr, "")

  const ci = { name: "Desktop", pull_requests: [{ number: 307 }], head_sha: "head" }
  assert.equal((await select("workflow_run", { workflow_run: ci })).pr, "307")
  assert.equal((await select("workflow_run", { workflow_run: { ...ci, pull_requests: [{ number: 307 }, { number: 307 }] } })).pr, "307")
  await assert.rejects(select("workflow_run", { workflow_run: { ...ci,
    pull_requests: [{ number: 307 }, { number: 278 }] } }), /multiple PRs/)
  const fallback = { ...ci, pull_requests: [], head_repository: { owner: { login: "contributor" } }, head_branch: "fix" }
  assert.equal((await select("workflow_run", { workflow_run: fallback })).pr, "307")
  matching = [{ number: 307, head: { sha: "old-head" } }]
  assert.equal((await select("workflow_run", { workflow_run: fallback })).pr, "")

  const relay = { ...ci, name: "PR review conversation", display_title: "PR 307 pull_request_review_comment 123",
    path: ".github/workflows/pr-review-signal.yml", event: "pull_request_review_comment", conclusion: "success" }
  assert.deepEqual(await select("workflow_run", { workflow_run: relay }), {
    pr: "307", trigger: "comment", kind: "inline", commentId: "123", publish: "true", wait: "true",
  })
  for (const override of [{ conclusion: "failure" }, { path: ".github/workflows/fake.yml" },
    { display_title: "PR 278 pull_request_review_comment 123" }, { event: "pull_request_review" }]) {
    assert.equal((await select("workflow_run", { workflow_run: { ...relay, ...override } })).pr, "")
  }
  const item = { number: 278, user: contributor }
  const issue = () => select("issues", { action: "opened", issue: item })
  process.env.SWAMPED_TRIAGE = "false"
  assert.equal((await issue()).pr, "")
  process.env.SWAMPED_TRIAGE = "true"
  assert.equal((await issue()).trigger, "triage-issue")
  assert.equal((await issue()).wait, "false")
  const openedPR = (draft = false) => select("pull_request_target", { action: "opened", pull_request: { ...item, draft } })
  assert.equal((await openedPR()).trigger, "activity")
  assert.equal((await openedPR(true)).trigger, "triage-pr")
  process.env.AUTO_REVIEW_ALL_PRS = "false"
  assert.equal((await openedPR()).trigger, "triage-pr")
  assert.equal((await openedPR()).wait, "false")
  process.env.SWAMPED_TRIAGE = "false"
  assert.equal((await openedPR()).pr, "")

  process.env.SKIP_FEATURE_APPROVAL_FOR = "contributor"
  assert.equal((await openedPR()).pr, "") // Approval by itself never opts in.
  process.env.AUTO_REVIEW_AUTHORS = "contributor2, *"
  assert.equal((await openedPR()).pr, "")
  process.env.AUTO_REVIEW_AUTHORS = "other, @Contributor"
  assert.equal((await openedPR()).pr, "278")
  assert.equal((await request("Looks good", contributor)).pr, "") // Commenter alone cannot opt in.
  const activity = (user: typeof contributor, number = 278) => select("issue_comment", {
    action: "created", issue: { ...item, number, user, pull_request: {} }, comment, sender: contributor })
  assert.equal((await activity(contributor)).pr, "278")
  assert.equal((await activity({ ...contributor, login: "someone-else" })).pr, "")
  assert.equal((await activity({ ...contributor, type: "Bot" })).pr, "")
  assert.equal((await activity(contributor, 136)).pr, "")
  process.env.SWAMPED_TRIAGE = "true"
  assert.equal((await openedPR()).trigger, "activity")
  assert.equal((await openedPR(true)).trigger, "triage-pr")
  const before = openingReads
  process.env.EXCLUDE_PRS_OPENED_BEFORE = "2024-02-29"
  assert.equal((await select("workflow_run", { workflow_run: followedRelay })).pr, "278")
  assert.equal(openingReads, before + 1)
  process.env.EXCLUDE_PRS_OPENED_BEFORE = "2024-03-01"
  assert.equal((await select("workflow_run", { workflow_run: followedRun })).pr, "")
})
