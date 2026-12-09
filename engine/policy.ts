export function excluded(pr: number) { return prInList(pr, process.env.EXCLUDED_PRS || "") }

export type Trigger = "review" | "activity" | "comment" | "sync" | "ci"

export function openingCutoff(date: string) {
  if (!date) return undefined
  const time = Date.parse(date + "T00:00:00Z")
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== date)
    throw Error("exclude_prs_opened_before must be a valid YYYY-MM-DD date")
  return time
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
    .replace(/(?:,? please)?[.!?]*$/, "")
  return /^(?:re-?)?review(?: (?:this(?: (?:pr|pull request))?|it))?(?: again)?$/.test(request) ||
    /^(?:run|start|can i get|could i get) (?:a|another) (?:code )?review$/.test(request)
}
