import { api, authoredBy, maintainer, target, type AuthoredBody } from "./github.ts"

// Resolve only explicit references in the PR description. No URL is ever fetched.
export function issueNumbers(body: string) {
  const repo = (target.owner + "/" + target.repo).toLowerCase()
  const result = new Set<number>()
  const text = body.replace(/<!--[\s\S]*?-->|\x60\x60\x60[\s\S]*?\x60\x60\x60|\x60[^\n\x60]*\x60/g, " ")
  const refs = /(?:^|[\s([,])(?:https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/|(?:([\w.-]+\/[\w.-]+))?#)([1-9]\d{0,8})\b/gi
  for (const [, urlRepo, shortRepo, number] of text.matchAll(refs)) {
    if ((urlRepo || shortRepo || repo).toLowerCase() !== repo) continue
    result.add(Number(number))
    if (result.size === 3) break
  }
  return [...result]
}

type Issue = { title: string; body: string; comments: { nodes: AuthoredBody[] } }

export async function linkedIssues(body: string) {
  const issues = await Promise.all(issueNumbers(body).map(async number => {
    try {
      const { repository } = await api.graphql<{ repository: { issue: Issue | null } }>(
        `query ScopeIssue($owner:String!,$repo:String!,$number:Int!) {
          repository(owner:$owner,name:$repo) { issue(number:$number) {
            title body comments(last:20) { nodes {
              body lastEditedAt author { __typename login } editor { __typename login }
            } }
          } }
        }`, { ...target, number })
      const issue = repository.issue
      if (!issue) return
      const maintainerComments = issue.comments.nodes.filter(c => authoredBy(c, maintainer, "User"))
        .slice(-3).map(c => c.body.slice(0, 800))
      return { number, title: issue.title, body: issue.body.slice(0, 1200), maintainerComments }
    } catch {
      // A reference can also name a PR, a deleted issue or an inaccessible issue.
      return
    }
  }))
  return issues.filter(issue => issue !== undefined)
}
