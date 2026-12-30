export function excluded(pr: number) { return prInList(pr, process.env.EXCLUDED_PRS || "") }

export type Trigger = "review" | "activity" | "comment" | "sync" | "ci"

export function openingCutoff(date: string) {
  if (!date) return undefined
  const time = Date.parse(date + "T00:00:00Z")
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== date)
    throw Error("exclude_prs_opened_before must be a valid YYYY-MM-DD date")
  return time
}

// Only the GitHub PR author can qualify. Never use a commenter, pusher or commit author.
export function authorInList(author: { login?: string; type?: string } | null | undefined, list = "") {
  if (author?.type !== "User" || !author.login || !/^[a-z0-9-]{1,39}$/i.test(author.login)) return false
  const login = author.login.toLowerCase()
  return list.toLowerCase().split(/[\s,]+/).some(entry => entry.replace(/^@/, "") === login)
}

export function prInList(pr: number, list: string) {
  return list.split(/[\s,]+/).some((value) => /^[1-9]\d*$/.test(value) && Number(value) === pr)
}

// Match a direct request, so quoting or discussing a review doesn't spend model tokens.
export function asksForReview(body: string) {
  const request = body.trim().toLowerCase()
    .replace(/^posted by an agent(?: with input from me)?\r?\n\s*/, "")
    .replace(/^swamped[,:]?\s+/, "")
    .replace(/^(?:can|could|would) you /, "")
    .replace(/^please /, "")
    .replace(/(?:,? (?:please|plz))*[.!?]*$/, "")
  return /^(?:re-?)?review(?: (?:this(?: (?:pr|pull request))?|it))?(?: again)?$/.test(request) ||
    /^(?:(?:run|start) (?:(?:a|another) )?|(?:can i get|could i get) (?:a|another) )(?:code )?review$/.test(request)
}
