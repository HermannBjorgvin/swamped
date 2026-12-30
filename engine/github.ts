import { hasStatusIntake, isIntakeComment, readIntake } from "./intake.ts"
import { courtesy, summaryItems } from "./history.ts"
import { asksForReview, authorInList } from "./policy.ts"
import { Octokit } from "@octokit/rest"
import { createHash } from "node:crypto"
import { type Input } from "./verdict.ts"
import { source as code, type SourceFile } from "./source.ts"
import { type Reply } from "./replies.ts"
import { statusHeading } from "./status.ts"

export const api = new Octokit({ auth: process.env.GH_TOKEN || undefined })
const repository = process.env.GITHUB_REPOSITORY || ""
if (!/^[\w.-]+\/[\w.-]+$/.test(repository)) throw Error("GITHUB_REPOSITORY must identify the caller")
const [owner, repo] = repository.split("/")
export const maintainer = process.env.PR_MAINTAINER || owner
if (!/^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?$/i.test(maintainer)) throw Error("Invalid maintainer login")
export const target = { owner, repo }
export const heading = statusHeading
const legacyHeading = `## ${repo} PR review`
const legacyVerdictHeading = `${repo} code review`
// The caller also verifies the bot author. Keep legacy reviews recognizable.
export const isSwampedReview = (body: string | null | undefined) => !!body &&
  (body.startsWith(legacyVerdictHeading + "\n") || /\n<!-- swamped-review-v1 base:[a-f0-9]{40} -->$/.test(body))
export const digest = (data: unknown) => createHash("sha256").update(JSON.stringify(data)).digest("hex")

type Page<T> = { nodes: T[]; pageInfo: { hasNextPage: boolean; endCursor: string } }
type Comment = {
  fullDatabaseId: string
  path: string
  line: number | null
  id: string
  body: string
  author: { login: string; __typename?: string } | null
  pullRequestReview?: { body: string; author: { login: string; __typename?: string } | null } | null
  updatedAt: string
}
type Thread = { id: string; isResolved: boolean; isOutdated: boolean; comments: Page<Comment> }
const page = "pageInfo { hasNextPage endCursor }"
const comment = "nodes { id fullDatabaseId path line body authorAssociation author { login __typename } updatedAt pullRequestReview { body author { login __typename } } }"
async function reviewThreads(number: number) {
  const all: Thread[] = []
  let after: string | null = null
  do {
    const query = `query($owner:String!,$repo:String!,$number:Int!,$after:String){
      repository(owner:$owner,name:$repo){pullRequest(number:$number){reviewThreads(first:100,after:$after){
      ${page} nodes { id isResolved isOutdated comments(first:100){ ${comment} ${page} } } }}}}`
    const result = await api.graphql<{ repository: { pullRequest: { reviewThreads: Page<Thread> } } }>(
      query,
      { ...target, number, after },
    )
    const threads: Page<Thread> = result.repository.pullRequest.reviewThreads
    for (const thread of threads.nodes) {
      while (thread.comments.pageInfo.hasNextPage) {
        const next = await api.graphql<{ node: { comments: Page<Comment> } }>(
          `query($id:ID!,$after:String!){node(id:$id){... on PullRequestReviewThread{comments(first:100,after:$after){${comment} ${page}}}}}`,
          { id: thread.id, after: thread.comments.pageInfo.endCursor },
        )
        thread.comments.nodes.push(...next.node.comments.nodes)
        thread.comments.pageInfo = next.node.comments.pageInfo
      }
      all.push(thread)
    }
    after = threads.pageInfo.hasNextPage ? threads.pageInfo.endCursor : null
  } while (after)
  return all
}

type Actor = { __typename: string; login: string }
export type AuthoredBody = { body: string; author: Actor | null; editor: Actor | null; lastEditedAt: string | null }
type Version = AuthoredBody & { id: string; createdAt: string }

// Read the body and its provenance together. REST's user identifies the creator even after an edit.
async function commentVersions(ids: (string | undefined)[]) {
  const unique = [...new Set(ids.filter((id): id is string => !!id))]
  if (!process.env.GH_TOKEN || !unique.length) return new Map<string, Version>()
  const versions = new Map<string, Version>()
  for (let i = 0; i < unique.length; i += 100) {
    const { nodes } = await api.graphql<{ nodes: (Version | null)[] }>(
      `query CommentVersions($ids:[ID!]!) { nodes(ids:$ids) { id ... on Comment {
        body createdAt lastEditedAt author { __typename login } editor { __typename login }
      } } }`, { ids: unique.slice(i, i + 100) },
    )
    for (const n of nodes) if (n?.author) versions.set(n.id, n)
  }
  return versions
}

export function authoredBy(version: AuthoredBody, login: string, type: string) {
  if (version.author?.__typename !== type ||
      version.author.login.toLowerCase().replace(/\[bot\]$/, "") !== login.toLowerCase()) return false
  if (!version.editor) return version.lastEditedAt === null
  return version.editor.__typename === type && version.editor.login.toLowerCase().replace(/\[bot\]$/, "") === login.toLowerCase()
}

function authoredVersion(version: Version | undefined, body: string | null | undefined, login: string, type: string) {
  return !!version && version.body === body && authoredBy(version, login, type)
}

// The maintainer's request is the opt-in record, including requests made before installation.
export async function hasReviewRequest(number: number) {
  let after: string | null = null
  do {
    const result = await api.graphql<{ repository: { pullRequest: { comments: Page<AuthoredBody> } } }>(
      `query ReviewRequests($owner:String!, $repo:String!, $number:Int!, $after:String) {
        repository(owner:$owner,name:$repo) { pullRequest(number:$number) {
          comments(first:100,after:$after) { ${page} nodes {
            body lastEditedAt author { __typename login } editor { __typename login }
          } }
        } }
      }`, { ...target, number, after })
    const comments: Page<AuthoredBody> = result.repository.pullRequest.comments
    if (comments.nodes.some(c => authoredBy(c, maintainer, "User") && asksForReview(c.body))) return true
    after = comments.pageInfo.hasNextPage ? comments.pageInfo.endCursor : null
  } while (after)
  return false
}

export async function snapshot(number: number, cached?: { files: SourceFile[]; mergeBase: string }) {
  const args = { ...target, pull_number: number, per_page: 100 }
  const { data: pr } = await api.rest.pulls.get(args)
  const active = pr.state === "open" && !pr.draft
  const gaps: string[] = []
  const [checkout, comments, reviews, threads] = await Promise.all([
    cached || (active ? code.read(`${owner}/${repo}`, pr.base.sha, pr.head.sha) : { files: [] as SourceFile[], mergeBase: pr.base.sha }),
    api.paginate(api.rest.issues.listComments, { ...target, issue_number: number, per_page: 100 }),
    api.paginate(api.rest.pulls.listReviews, args),
    process.env.GH_TOKEN ? reviewThreads(number) : Promise.resolve([] as Thread[]),
  ])
  const { files, mergeBase } = checkout
  if (!process.env.GH_TOKEN) gaps.push("Authenticated review-thread data unavailable")
  const summary = comments.find(
    (c) => c.user?.login === "github-actions[bot]" &&
      (c.body?.startsWith(heading + "\n") || c.body?.startsWith(legacyHeading + "\n")),
  )
  const intakeComments = comments.filter((c) =>
    c.user?.login === "github-actions[bot]" && isIntakeComment(c.body),
  )
  const legacyIntake = intakeComments.at(-1)
  const versions = await commentVersions([summary?.node_id, legacyIntake?.node_id])
  const botAuthored = (c: typeof summary) => !!c && authoredVersion(
    versions.get(c.node_id), c.body, "github-actions", "Bot",
  )
  const intake = botAuthored(summary) && hasStatusIntake(summary!.body || "") ? summary : legacyIntake
  const trustedIntake = botAuthored(intake)
  const priorIntake = trustedIntake ? readIntake(intake!.body!) : undefined
  const previous = botAuthored(summary) ? summary!.body || "" : ""
  // Every event can recover missed replies, including inline replies and edits.
  // Read body and editor provenance together before attributing any decision.
  const candidates = [
    ...comments.map(c => ({ id: c.node_id, login: c.user?.login, body: c.body, state: undefined as string | undefined,
      origin: { kind: "conversation" as const } })),
    ...reviews.map(r => ({ id: r.node_id, login: r.user?.login, body: r.body, state: r.state,
      origin: { kind: "review" as const } })),
    ...threads.flatMap(t => t.comments.nodes.map(c => ({ id: c.id, login: c.author?.login, body: c.body, state: undefined as string | undefined,
      origin: { kind: "inline" as const, thread: t.id, path: c.path, root: t.comments.nodes[0]?.body } }))),
  ].filter(c => c.login && !/\[bot\]$/.test(c.login) && c.login !== "github-actions" && (c.body?.trim() || c.state === "CHANGES_REQUESTED"))
  const bodies = await commentVersions(candidates.map(c => c.id))
  const replies: Reply[] = []
  for (const c of candidates) {
    const v = bodies.get(c.id)
    if (!v || !c.login || !authoredVersion(v, c.body, c.login, "User")) continue
    const at = v.lastEditedAt || v.createdAt
    if (!Number.isFinite(Date.parse(at))) throw Error("Reply timestamp unavailable")
    replies.push({ id: v.id, login: c.login, at: new Date(at).toISOString(), body: v.body, origin: c.origin, ...(c.state ? { state: c.state } : {}) })
  }
  replies.sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id))
  // Older summaries recorded unresolved items with bare status labels.
  const outstanding = [...previous.matchAll(/^- \*\*(?:blocking|evidence|preference|issue \(blocking\):|question:|question \(maintainer\):)\*\* .+$/gm)].map(
    (m, i) => ({ id: "previous-" + (i + 1), text: m[0] }),
  )
  // Top-level findings live in the formal review, not in the status brief.
  // Require their disposition on the next review just like inline threads.
  const latestReview = reviews.findLast(r => r.user?.login === "github-actions[bot]" && isSwampedReview(r.body))
  outstanding.push(...[...(latestReview?.body || "").matchAll(/^- \*\*(?:issue \(blocking\):|question:|question \(maintainer\):)\*\* .+$/gm)]
    .map((m, i) => ({ id: `review-${latestReview!.id}-${i + 1}`, text: m[0] })))
  const relevantThreads = threads
  const conversation = comments.filter((c) => {
    if (c.id === summary?.id || courtesy(c.body)) return false
    if (c.user?.login !== "github-actions[bot]") return true
    if (/<!-- review-attention:[^>]+ -->$/.test(c.body || "")) return false
    if (/<!-- scope-attention:[^>]+ -->$/.test(c.body || "")) return false
    // Welcome links can arrive while intake runs; they do not change the review snapshot.
    return !c.body?.startsWith("Thanks for opening this pull request.") &&
      !isIntakeComment(c.body) && !c.body?.startsWith(`## Previous ${repo} PR intake\n`)
  })
  const legacy = conversation.filter(
    (c) => c.user?.login === "github-actions[bot]" && /^## Claude review(?:\s|$)/i.test(c.body || ""),
  )
  const summaryChecks = [
    ...outstanding,
    ...legacy.flatMap((c) => summaryItems("comment-" + c.id, c.body || "")),
    ...reviews
      .filter((r) => r.state === "CHANGES_REQUESTED" && !(r.user?.login === "github-actions[bot]" && isSwampedReview(r.body)))
      .flatMap((r) =>
        summaryItems(
          "review-" + r.id,
          r.body?.trim() || "Changes requested. Verify the associated threads and review history.",
        ),
      ),
  ]
  const context = {
    previous,
    priorIntake,
    title: pr.title,
    body: pr.body,
    author: pr.user.login,
    autoScope: process.env.SWAMPED_AUTO_SCOPE === "true",
    featurePreapproved: authorInList(pr.user, process.env.SKIP_FEATURE_APPROVAL_FOR),
    ownerAuthored: pr.user.login.toLowerCase() === maintainer.toLowerCase(),
    base: pr.base.sha,
    head: pr.head.sha,
    mergeBase,
    files,
    summaryChecks,
    comments: conversation.map((c) => ({
      id: c.id,
      nodeId: c.node_id,
      author: c.user?.login,
      association: c.author_association,
      body: c.body,
      updated: c.updated_at,
    })),
    reviews: reviews
      .filter((r) => r.body || ["CHANGES_REQUESTED", "APPROVED", "DISMISSED"].includes(r.state))
      .map((r) => ({
        id: r.id,
        nodeId: r.node_id,
        author: r.user?.login,
        association: r.author_association,
        commit: r.commit_id,
        updated: r.submitted_at,
        body: r.body,
        state: r.state,
      })),
    threads: relevantThreads,
  }

  const input: Input = {
    active,
    sha: pr.head.sha,
    ci: active ? await reportedCI(number, pr) : "no checks reported yet",
    gaps,
    threads: [...relevantThreads.map((t) => t.id), ...summaryChecks.map((f) => f.id)],
  }
  return { number, input, context, intake, intakeComments, summary, previous, outstanding, replies }

}


type Revision = { head: { sha: string; ref: string; repo: { id: number; owner: { login: string } } | null }; base: { sha: string } }
type Context =
  | { __typename: "StatusContext"; state: string }
  | { __typename: "CheckRun"; status: string; conclusion: string | null;
      checkSuite: { workflowRun: { workflow: { name: string } } | null } | null }

const ownWorkflow = (name?: string | null) =>
  !!name && (name === process.env.GITHUB_WORKFLOW || name === "PR review conversation")

async function checkStates(number: number, sha: string) {
  const states: string[] = []
  let after: string | null = null
  do {
    type Response = { repository: { pullRequest: { commits: { nodes: { commit: {
      oid: string; statusCheckRollup: { contexts: Page<Context> } | null
    } }[] } } } }
    const result: Response = await api.graphql<Response>(
      `query ReportedChecks($owner:String!, $repo:String!, $number:Int!, $after:String) {
        repository(owner:$owner,name:$repo){pullRequest(number:$number){commits(last:1){nodes{commit{
          oid statusCheckRollup{contexts(first:100,after:$after){${page} nodes{
            __typename ... on StatusContext{state}
            ... on CheckRun{status conclusion checkSuite{workflowRun{workflow{name}}}}
          }}}
        }}}}}
      }`, { ...target, number, after })
    const commit = result.repository.pullRequest.commits.nodes[0]?.commit
    if (commit?.oid !== sha) throw Error("PR head changed while reading checks")
    const contexts = commit.statusCheckRollup?.contexts
    for (const check of contexts?.nodes || []) {
      if (check.__typename === "StatusContext") states.push(check.state)
      else if (!ownWorkflow(check.checkSuite?.workflowRun?.workflow.name))
        states.push(check.status === "COMPLETED" ? check.conclusion || "UNKNOWN" : check.status)
    }
    after = contexts?.pageInfo.hasNextPage ? contexts.pageInfo.endCursor : null
  } while (after)
  return states
}

async function awaitingApproval(number: number, { head, base }: Revision) {
  // Fork runs can require approval before GitHub creates any check runs.
  const runs = await api.paginate(api.rest.actions.listWorkflowRunsForRepo, {
    ...target, event: "pull_request", head_sha: head.sha, per_page: 100,
  })
  const latest = new Map<number, typeof runs[number]>()
  for (const run of runs) {
    if (ownWorkflow(run.name) || !head.repo || run.head_repository?.id !== head.repo.id || run.head_branch !== head.ref) continue
    if (run.pull_requests?.length && !run.pull_requests.some(p => p.number === number && p.base.sha === base.sha)) continue
    const prior = latest.get(run.workflow_id)
    if (!prior || run.id > prior.id) latest.set(run.workflow_id, run)
  }
  const gated = [...latest.values()].filter(run => run.conclusion === "action_required")
  if (gated.some(run => run.pull_requests?.length)) return true
  if (!gated.length || !head.repo) return false
  // GitHub often omits the PR association on fork runs. A fork branch can also
  // target two base branches, so only infer approval for an unambiguous head.
  const candidates = await api.paginate(api.rest.pulls.list, {
    ...target, state: "open", head: head.repo.owner.login + ":" + head.ref, per_page: 100,
  })
  const matching = candidates.filter(pr => pr.head.sha === head.sha && pr.head.repo?.id === head.repo?.id)
  return matching.length === 1 && matching[0].number === number
}

export async function reportedCI(number: number, revision: Revision): Promise<Input["ci"]> {
  try {
    const [states, approval] = await Promise.all([checkStates(number, revision.head.sha), awaitingApproval(number, revision)])
    return ciStatus(states, approval)
  } catch (error) {
    console.warn("CI status unavailable:", error instanceof Error ? error.message : "GitHub request failed")
    return "unavailable"
  }
}

export function ciStatus(states: string[], approval = false): Input["ci"] {
  const failed = states.some(s => ["FAILURE", "ERROR", "TIMED_OUT", "STARTUP_FAILURE", "CANCELLED", "STALE"].includes(s))
  if (approval) return failed ? "failed; also awaiting maintainer approval" : "awaiting maintainer approval"
  if (failed) return "failed"
  if (states.includes("ACTION_REQUIRED")) return "action required"
  if (!states.length) return "no checks reported yet"
  if (states.some(s => !["SUCCESS", "SKIPPED", "NEUTRAL"].includes(s))) return "pending"
  return states.includes("SUCCESS") ? "passed" : "skipped or neutral"
}
