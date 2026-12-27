// New issues and PRs outside automatic review never need a checkout or Opus.
import { mkdir } from "node:fs/promises"
import { api, target } from "./github.ts"
import { load, output, save } from "./runtime.ts"
import { choices, external, publishOnly, selectSuggestions, type Suggestions } from "./triage.ts"
import { picks } from "./intake.ts"

const file = ".review/handoff.json"
type Result = { number: number; pr: boolean; updated: string; suggestions: Suggestions }

export async function standalone(number: number, pr: boolean, stage: string) {
  if (process.env.SWAMPED_TRIAGE !== "true") return
  if (stage === "analyze") {
    const { data } = await api.rest.issues.get({ ...target, issue_number: number })
    if (data.state !== "open" || !!data.pull_request !== pr || !external(data)) return
    const pool = await choices(number, data.title)
    if (!pool) return
    await mkdir(".review", { recursive: true })
    await save(".review/discovery.json", { title: data.title, body: data.body?.slice(0, 4000), ...pool })
    const { claude } = await import("./claude.ts")
    const suggestions = selectSuggestions(pool, picks.parse(await claude.run("discovery")))
    if (!suggestions) return
    await save(file, { number, pr, updated: data.updated_at, suggestions })
    await output({ active: true })
  } else if (stage === "publish" || stage === "report") {
    const result = await load<Result>(file)
    if (result.number !== number || result.pr !== pr) throw Error("Triage artifact mismatch")
    if (stage === "publish") await publishOnly(number, pr, result.updated, result.suggestions)
  }
}
