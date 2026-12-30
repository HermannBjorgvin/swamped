import { test } from "node:test"
import assert from "node:assert/strict"
import { api } from "./github.ts"
import { issueNumbers, linkedIssues } from "./linked-issues.ts"

test("scope context is bounded and restricted to explicit local issue references", () => {
  assert.deepEqual(issueNumbers("Relates to #42. #42, example-org/Widget#12 and [this](https://github.com/Example-org/widget/issues/7). #13"), [42, 12, 7])
  assert.deepEqual(issueNumbers("other/repo#1 https://github.com/other/repo/issues/2 https://example.com/#3 " +
    "https://github.com/example-org/Widget/pull/4 `#5` <!-- #6 --> #0"), [])
})

test("issue context includes only verified maintainer replies and tolerates failed lookups", async t => {
  const owner = { __typename: "User", login: "Review-Owner" }
  const reply = { body: "A welcome addition!", author: owner, editor: null, lastEditedAt: null }
  t.mock.method(api, "graphql", async (_: string, args: {number: number}) => {
    if (args.number === 2) throw Error("inaccessible")
    if (args.number === 3) return { repository: { issue: null } }
    return { repository: { issue: { title: "A request", body: "x".repeat(3000), comments: { nodes: [
      reply, { ...reply, author: { ...owner, login: "contributor" } },
      { ...reply, editor: { ...owner, login: "other" }, lastEditedAt: "today" },
      { ...reply, author: { ...owner, __typename: "Bot" } },
    ] } } } }
  })
  assert.deepEqual(await linkedIssues("Relates to #1, #2 and #3"), [
    { number: 1, title: "A request", body: "x".repeat(1200), maintainerComments: [reply.body] },
  ])
})
