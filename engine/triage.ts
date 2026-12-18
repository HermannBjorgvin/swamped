import { api, maintainer, target } from "./github.ts"
import { statusPattern, statusHeading, statusLine, withFooter } from "./status.ts"

type Candidate = { number: number; title: string; kind: "issues" | "pull" | "discussions" }
export type Choices = { labels: string[]; candidates: Candidate[] }
export type Suggestions = { labels: string[]; related: Candidate[] }
// Label names can be commands to other automation. Never let a model pick
// arbitrary repository labels or signal a decision (e.g. approved, duplicate).
const topical = (label: string) => /^(?:(?:type|kind)[:/] ?)?(?:bug|enhancement|feature|feature request|documentation|docs|question|accessibility|performance|hardware|firmware|desktop|tests?|ui|ux|refactor|maintenance|dependencies|build|ci)$/i.test(label)
const day = 86400000
const repoUrl = `https://github.com/${target.owner}/${target.repo}`

export function external(item: { user?: { type?: string; login?: string } | null; author_association?: string }) {
  const login = item.user?.login?.toLowerCase()
  return !!login && item.user?.type === "User" && item.author_association !== "OWNER" &&
    login !== maintainer.toLowerCase() && login !== target.owner.toLowerCase()
}

// Only use public repository metadata. A missing or inaccessible optional
// source must not interrupt scope assessment or spend another model call.
async function discussions(): Promise<Candidate[]> {
  try {
    if (!(await api.rest.repos.get(target)).data.has_discussions) return []
    const result = await api.graphql<{ repository: { discussions: { nodes: {
      number: number; title: string; closed: boolean
    }[] } } }>(`query RecentDiscussions($owner:String!,$repo:String!){
      repository(owner:$owner,name:$repo){discussions(first:40, orderBy:{field:UPDATED_AT,direction:DESC}){
        nodes{number title closed}
      }}
    }`, target)
    return result.repository.discussions.nodes.filter(d => !d.closed).map(d =>
      ({ number: d.number, title: d.title, kind: "discussions" }))
  } catch { return [] }
}

export async function choices(number: number, title: string): Promise<Choices | undefined> {
  try {
    // The issues endpoint includes PRs. Count openings, never CI runs or replies.
    const recent = (await api.rest.issues.listForRepo({ ...target, state: "all", sort: "created",
      direction: "desc", per_page: 100 })).data
    const opened = recent.filter(i => external(i) && Date.parse(i.created_at) > Date.now() - day)
    if (opened.length > 20 || !opened.some(i => i.number === number)) return
    const labels = (await api.rest.issues.listLabelsForRepo({ ...target, per_page: 100 })).data.map(l => l.name).filter(topical)
    const keyword = title.toLowerCase().match(/[\p{L}\p{N}]{3,40}/gu)?.sort((a, b) => b.length - a.length)[0]
    const hits = keyword ? await api.rest.search.issuesAndPullRequests({
      q: `repo:${target.owner}/${target.repo} in:title "${keyword}"`, per_page: 12,
    }).then(r => r.data.items).catch(() => []) : []
    const candidates = new Map<number, Candidate>()
    for (const i of [...hits, ...recent.slice(0, 15)]) {
      if (i.number === number || !i.html_url.startsWith(repoUrl + "/")) continue
      candidates.set(i.number, { number: i.number, title: i.title, kind: i.pull_request ? "pull" : "issues" })
    }
    for (const d of await discussions()) if (d.number !== number) candidates.set(d.number, d)
    if (labels.length || candidates.size) return { labels, candidates: [...candidates.values()] }
  } catch {
    console.warn("Skipping optional triage because repository metadata was unavailable.")
    return
  }
}

// Model output is a shortlist of identifiers, never markdown, URLs or API arguments.
export function selectSuggestions(pool?: Choices, pick?: { labels: string[]; related: number[] }): Suggestions | undefined {
  if (!pool || !pick) return
  const labels = [...new Set(pick.labels)].filter(l => topical(l) && pool.labels.includes(l)).slice(0, 3)
  const related = [...new Set(pick.related)].flatMap(n => pool.candidates.filter(c => c.number === n)).slice(0, 5)
  if (labels.length || related.length) return { labels, related }
}

export async function addLabels(number: number, labels: string[]) {
  if (!labels.length) return
  try {
    const current = (await api.rest.issues.listLabelsForRepo({ ...target, per_page: 100 })).data
    const allowed = labels.filter(l => topical(l) && current.some(c => c.name === l))
    if (allowed.length) await api.rest.issues.addLabels({ ...target, issue_number: number, labels: allowed })
  } catch { console.warn("Could not apply optional triage labels.") }
}

const marker = /\n\n<!-- possibly-related -->[\s\S]*?<!-- \/possibly-related -->/g
export function relatedBlock(items: Candidate[]) {
  if (!items.length) return ""
  const links = items.map(({ kind, number, title }) => {
    const type = kind === "issues" ? "Issue" : kind === "pull" ? "PR" : "Discussion"
    const safe = title.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").replace(/[\x21-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e]/g, c => `&#${c.charCodeAt(0)};`)
    return `- [${type} #${number} — ${safe}](${repoUrl}/${kind}/${number})`
  })
  return "\n\n<!-- possibly-related -->\n\n### Possibly related\n\n" + links.join("\n") + "\n\n<!-- /possibly-related -->"
}

export function withRelated(body: string, previous: string, suggestions?: Suggestions) {
  const clean = body.replace(marker, "")
  const block = suggestions ? relatedBlock(suggestions.related) : previous.match(marker)?.[0]
  if (!block) return clean
  const after = clean.includes("<!-- /pr-brief -->") ? "<!-- /pr-brief -->" : statusPattern
  return clean.replace(after, line => line + block)
}

// On-demand and draft PRs can receive links without starting a code review.
// A later intake recognizes and edits this same bot-owned status comment.
export async function publishOnly(number: number, pr: boolean, updated: string, suggestions: Suggestions) {
  const args = { ...target, issue_number: number }
  const { data } = await api.rest.issues.get(args)
  if (data.state !== "open" || !!data.pull_request !== pr || !external(data) || data.updated_at !== updated) return
  const comments = await api.paginate(api.rest.issues.listComments, { ...args, per_page: 100 })
  const existing = comments.some(c => c.user?.login === "github-actions[bot]" &&
    (c.body?.startsWith(statusHeading + "\n") || c.body?.includes("<!-- possibly-related -->")))
  await addLabels(number, suggestions.labels)
  if (!existing && suggestions.related.length) {
    const heading = pr ? statusHeading + "\n\n" + statusLine("Review not requested") : "Thanks for opening this issue."
    const body = heading + relatedBlock(suggestions.related)
    await api.rest.issues.createComment({ ...args, body: pr ? withFooter(body, process.env.SWAMPED_SHOW_BANNER !== "false") : body })
  }
}
