export function excluded(pr: number) { return inPilot(pr, process.env.EXCLUDED_PRS || "") }

export type Trigger = "review" | "activity" | "comment" | "sync" | "ci"

export function inPilot(pr: number, list: string) {
  return list.split(/[\s,]+/).some((value) => /^[1-9]\d*$/.test(value) && Number(value) === pr)
}
