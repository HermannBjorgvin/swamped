export function excluded(pr: number) { return prInList(pr, process.env.EXCLUDED_PRS || "") }

export type Trigger = "review" | "activity" | "comment" | "sync" | "ci"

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
