import { test } from "node:test"
import assert from "node:assert/strict"
import { resolvableThreads } from "./threads.ts"
import type { Snapshot } from "./freshness.ts"
import type { Assessment } from "./verdict.ts"

test("only verified fixes in our own or explicitly enabled legacy Claude bot threads are resolved", t => {
  const original = process.env.RESOLVE_LEGACY_CLAUDE_THREADS
  t.after(() => { if (original === undefined) delete process.env.RESOLVE_LEGACY_CLAUDE_THREADS; else process.env.RESOLVE_LEGACY_CLAUDE_THREADS = original })
  process.env.RESOLVE_LEGACY_CLAUDE_THREADS = "true"
  const thread = (id: string, login: string, type = "Bot", body = "Widget code review\nChanges requested.") => ({
    id, isResolved: false, isOutdated: false,
    comments: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ id, fullDatabaseId: "1", body: "Issue", path: "file", line: 1,
      updatedAt: "2026-01-01", author: { login, __typename: type }, pullRequestReview: { body, author: { login, __typename: type } } }] },
  })
  const snapshot = { context: { threads: [thread("own", "github-actions"), thread("legacy", "claude"),
    thread("marked", "github-actions", "Bot", "@author\n\nChanges requested.\n\n<!-- swamped-review-v1 base:" + "b".repeat(40) + " -->"),
    thread("human", "maintainer", "User"), thread("fake", "claude", "User"), thread("other", "github-actions", "Bot", "Other automation"),
    thread("pending", "claude"), thread("ambiguous", "claude")] } } as unknown as Snapshot
  const finding = (thread: string, status: "fixed" | "needs_evidence" = "fixed") => ({ thread, status, detail: "Verified", path: "", line: 0 })
  const review: Assessment = { complete: true, summary: "Checked", findings: [
    ...["own", "legacy", "marked", "human", "fake", "other", "ambiguous"].map(id => finding(id)), finding("pending", "needs_evidence"), finding("ambiguous", "needs_evidence"),
  ] }
  assert.deepEqual(resolvableThreads(snapshot, review), ["own", "legacy", "marked"])
  assert.deepEqual(resolvableThreads(snapshot, { ...review, complete: false }), [])
  delete process.env.RESOLVE_LEGACY_CLAUDE_THREADS
  assert.deepEqual(resolvableThreads(snapshot, review), ["own", "marked"])
})
