import { test } from "node:test"
import assert from "node:assert/strict"
import { api, ciStatus, reportedCI } from "./github.ts"

test("CI summarizes checks without counting skipped checks as failures or approvals", () => {
  assert.equal(ciStatus([]), "no checks reported yet")
  assert.equal(ciStatus(["SKIPPED", "NEUTRAL"]), "skipped or neutral")
  assert.equal(ciStatus(["SUCCESS", "SKIPPED"]), "passed")
  assert.equal(ciStatus(["SUCCESS", "QUEUED"]), "pending")
  assert.equal(ciStatus(["ERROR"]), "failed")
  assert.equal(ciStatus(["ACTION_REQUIRED"]), "action required")
  assert.equal(ciStatus(["FAILURE"], true), "failed; also awaiting maintainer approval")
})

test("reads every rollup page and associates pre-job approval with this PR and latest workflow run", async t => {
  const old = process.env.GITHUB_WORKFLOW
  process.env.GITHUB_WORKFLOW = "Our Swamped caller"
  t.after(() => { if (old === undefined) delete process.env.GITHUB_WORKFLOW; else process.env.GITHUB_WORKFLOW = old })
  const revision = { head: { sha: "a".repeat(40), repo: { id: 5, owner: { login: "fork" } }, ref: "feature" }, base: { sha: "b".repeat(40) } }
  const mine = { id: 20, workflow_id: 8, head_repository: { id: 5 }, head_branch: "feature",
    pull_requests: [], conclusion: "action_required" }
  let runs = [{ ...mine, head_repository: { id: 6 } }, { ...mine, head_branch: "elsewhere" },
    { ...mine, pull_requests: [{ number: 9, base: revision.base }] }, { ...mine, name: "PR review conversation" }]
  const ownCheck = (name: string) => ({ __typename: "CheckRun", status: "IN_PROGRESS", conclusion: null,
    checkSuite: { workflowRun: { workflow: { name } } } })
  let ambiguous = false
  let external = "SUCCESS"
  api.hook.wrap("request", async (_request, opts) => {
    const url = api.request.endpoint(opts).url
    let data
    if (url.endsWith("/graphql")) {
      const { after, number } = opts.variables as { after: string | null; number: number }
      assert.equal(number, 42)
      const contexts = { nodes: after ? [{ __typename: "StatusContext", state: external }]
        : [ownCheck("Our Swamped caller"), ownCheck("PR review conversation"),
          { __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS", checkSuite: { workflowRun: null } }],
        pageInfo: { hasNextPage: !after, endCursor: after ? null : "next" } }
      data = { data: { repository: { pullRequest: { commits: { nodes: [{ commit: {
        oid: revision.head.sha, statusCheckRollup: { contexts },
      } }] } } } } }
    } else if (new URL(url).pathname.endsWith("/pulls")) {
      data = (ambiguous ? [42, 43] : [42]).map(number => ({ number, head: revision.head }))
    } else {
      assert.equal(new URL(url).searchParams.get("head_sha"), revision.head.sha)
      data = { total_count: runs.length, workflow_runs: runs }
    }
    return { url, status: 200, headers: {}, data } as never
  })
  const read = () => reportedCI(42, revision)
  assert.equal(await read(), "passed")
  runs = [mine]
  assert.equal(await read(), "awaiting maintainer approval")
  ambiguous = true
  assert.equal(await read(), "passed")
  ambiguous = false
  runs.push({ ...mine, id: 21, conclusion: "success" })
  assert.equal(await read(), "passed")
  external = "FAILURE"
  assert.equal(await read(), "failed")
})
