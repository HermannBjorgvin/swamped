import { test } from "node:test"
import assert from "node:assert/strict"
import { api } from "./github.ts"
import { choices, external, selectSuggestions, relatedBlock, publishOnly, withRelated, addLabels } from "./triage.ts"
import { makePlan } from "./runtime.ts"
import type { Snapshot } from "./freshness.ts"
import { statusLine } from "./status.ts"

const user = { type: "User", login: "outside" }
const number = 27
const item = { user, number, state: "open", title: "image preview", created_at: new Date().toISOString(), updated_at: "same" }
const repo = "https://github.com/example-org/Widget"
const candidate = { ...item, title: "Preview issue ](https://spam) @owner\n<!-- end -->", state: "closed",
  number: 7, html_url: repo + "/issues/7" }

test("candidate sources are bounded, optional and limited to this repository", async t => {
  for (const invalid of [{ user: { ...user, type: "Bot" } }, { user, author_association: "OWNER" },
    { user: { ...user, login: "Review-Owner" } }, { user: { ...user, login: "Example-Org" } }])
    assert.equal(external(invalid), false)
  let enabled = false, denied = false, burst = false, requests = 0
  api.hook.wrap("request", async (_, opts) => {
    const url = api.request.endpoint(opts).url
    let data: unknown
    if (url.includes("/issues?")) data = burst ? Array(21).fill(item) : [item]
    else if (url.includes("/labels")) data = [{ name: "bug" }, { name: "approved" }]
    else if (url.endsWith("/graphql")) {
      requests++
      if (denied) throw Error("No discussion access")
      data = { data: { repository: { discussions: { nodes: [{ number: 80, title: "Images", closed: false },
        { number: 82, title: "Archived", closed: true }] } } } }
    } else data = { has_discussions: enabled }
    return { url, data, status: 200, headers: {} } as never
  })
  t.mock.method(api.rest.search, "issuesAndPullRequests", async () => ({ data: { items: [candidate,
    { ...candidate, number: 8, html_url: repo + "/pull/8", pull_request: {} },
    { ...candidate, number: 4, html_url: repo + "-other/issues/4" }] } }))
  const load = () => choices(number, item.title)
  const initial = await load()
  assert.deepEqual(initial?.labels, ["bug"])
  assert.deepEqual(initial?.candidates.map(c => c.kind), ["issues", "pull"])
  assert.equal(requests, 0)
  enabled = true
  assert.deepEqual((await load())?.candidates.map(c => c.number), [7, 8, 80])
  denied = true
  assert.deepEqual(await load(), initial)
  assert.equal(requests, 2)
  burst = true
  assert.equal(await load(), undefined)
  assert.equal(requests, 2)
})

test("no invented links or labels, no duplicate greetings and no review opt-in from a shortlist", async t => {
  const options = { labels: ["bug", "approved", "automerge"], candidates: [
    { number: 7, kind: "issues" as const, title: candidate.title },
  ] }
  const picks = selectSuggestions(options, { labels: ["approved", "automerge", "bug"], related: [99, 7, 7] })!
  assert.deepEqual(picks.labels, ["bug"])
  assert.equal(picks.related.length, 1)
  assert.equal(selectSuggestions(options, { labels: ["fake"], related: [99] }), undefined)
  const block = relatedBlock(picks.related)
  assert.match(block, /### Possibly related/)
  assert.match(block, /Issue #7 — Preview issue/)
  assert.doesNotMatch(block, /@owner|\]\(https:\/\/spam|<!-- end -->/)
  let posted = "", pr = false, writes = 0
  const apiIssues = api.rest.issues
  t.mock.method(apiIssues, "get", async () => ({ data: { ...item, pull_request: pr ? {} : undefined } }))
  t.mock.method(api, "paginate", async () => posted ? [{ body: posted, user: { login: "github-actions[bot]" } }] : [])
  t.mock.method(apiIssues, "listLabelsForRepo", async () => ({ data: options.labels.map(name => ({ name })) }))
  t.mock.method(apiIssues, "addLabels", async (args: {labels:string[]}) => { assert.deepEqual(args.labels, ["bug"]) })
  t.mock.method(apiIssues, "createComment", async ({ body }: {body:string}) => { posted = body; writes++ })
  await addLabels(number, ["approved", "bug", "enhancement"])
  await publishOnly(number, false, "stale", picks)
  await publishOnly(number, false, "same", { ...picks, related: [] })
  assert.equal(writes, 0)
  await publishOnly(number, false, "same", picks)
  await publishOnly(number, false, "same", picks)
  assert.equal(writes, 1)
  assert.ok(posted.startsWith("Thanks for opening this issue."))
  pr = true
  posted = ""
  await publishOnly(number, true, "same", picks)
  assert.ok(posted.startsWith("## Review status"))
  assert.match(posted, /reed-bed.svg/)
  const snapshot = { input: { sha: "a" }, context: { base: "b" }, previous: posted, replies: [] } as unknown as Snapshot
  for (const event of ["ci", "sync"] as const) assert.equal(makePlan(snapshot, event).forceReview, true)
  const next = withRelated("## Review status\n\n" + statusLine("Waiting for author"), posted)
  assert.equal(withRelated(next, next), next)
  assert.ok(next.endsWith(block))
})

test("issue triage hands off without writes, then publishes only on the matching item", async t => {
  const { mkdtemp, rm } = await import("node:fs/promises")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  const { standalone } = await import("./standalone.ts")
  const { claude } = await import("./claude.ts")
  const cwd = process.cwd(), dir = await mkdtemp(join(tmpdir(), "swamped-issue-"))
  const env = process.env
  process.env = { ...env, SWAMPED_TRIAGE: "true", GITHUB_OUTPUT: join(dir, "output") }
  process.chdir(dir)
  t.after(async () => { process.chdir(cwd); process.env = env; await rm(dir, { recursive: true }) })
  let calls = 0, posts = 0
  t.mock.method(api.rest.issues, "get", async () => ({ data: item }))
  t.mock.method(api.rest.issues, "listForRepo", async () => ({ data: [item, candidate] }))
  t.mock.method(api.rest.issues, "listLabelsForRepo", async () => ({ data: [] }))
  t.mock.method(api.rest.search, "issuesAndPullRequests", async () => ({ data: { items: [] } }))
  t.mock.method(api.rest.repos, "get", async () => ({ data: { has_discussions: false } }))
  t.mock.method(api, "paginate", async () => [])
  t.mock.method(api.rest.issues, "createComment", async ({ body }: { body: string }) => {
    assert.match(body, /Possibly related/)
    posts++
  })
  t.mock.method(claude, "run", async (stage: string) => {
    assert.equal(stage, "discovery")
    calls++
    return { labels: [], related: [7] }
  })
  await standalone(number, false, "analyze")
  await standalone(number, false, "report")
  await assert.rejects(standalone(number + 1, false, "publish"), /mismatch/)
  assert.equal(posts, 0)
  await standalone(number, false, "publish")
  process.env.SWAMPED_TRIAGE = "false"
  await standalone(number, false, "analyze")
  await standalone(number, false, "publish")
  assert.equal(posts, 1)
  assert.equal(calls, 1)
})
