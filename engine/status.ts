export const statusHeading = "## Review status"
export const statusPattern = /^(?:Status: .+|(?:✅|🔧|⏳|⚠️) \*\*[^\n]+\*\*)$/m

export function statusLine(status: string) {
  const icon = status === "Recommend merge" ? "✅" : status === "Changes requested" ? "🔧"
    : status === "Review incomplete" ? "⚠️" : "⏳"
  return `${icon} **${status}**`
}
export function updateStatus(body: string, status: string) {
  return body.replace(/^## [^\n]+/, statusHeading).replace(statusPattern, statusLine(status))
    .replace(/^Current CI: .*\n?/gm, "")
}
export function readStatus(body: string) {
  const line = statusPattern.exec(body)?.[0] || ""
  return line.startsWith("Status: ") ? line.slice(8) : /\*\*(.+)\*\*/.exec(line)?.[1]
}

const questionsBlock = /\n\n<!-- open-questions -->[\s\S]*?<!-- \/open-questions -->/g
export const clearQuestions = (body: string) => body.replace(questionsBlock, "")
export function withQuestions(body: string, links: string[]) {
  const clean = clearQuestions(body)
  if (!links.length) return clean
  const block = "\n\n<!-- open-questions -->\n\n### Open questions\n\n" + links.map(l => "- " + l).join("\n") + "\n\n<!-- /open-questions -->"
  // Keep links above the collapsed audit trail and before terminal state markers.
  const at = clean.indexOf("\n\n<details>")
  if (at >= 0) return clean.slice(0, at) + block + clean.slice(at)
  const endBrief = clean.indexOf("<!-- /pr-brief -->")
  if (endBrief >= 0) {
    const end = endBrief + "<!-- /pr-brief -->".length
    return clean.slice(0, end) + block + clean.slice(end)
  }
  return clean.replace(statusPattern, line => line + block)
}

const briefBlock = /\n\n<!-- pr-brief -->[\s\S]*?<!-- \/pr-brief -->/g
export function withBrief(body: string, includes: string[] = [], highlights: string[] = [], stale = false) {
  const clean = body.replace(briefBlock, "")
  const revision = stale ? " (last assessed revision)" : ""
  const lines = [
    ...(includes.length ? ["### Includes" + revision, "", ...includes.map(s => "- " + s.replace(/\s+/g, " ").trim())] : []),
    ...(highlights.length ? ["", "### Worth noting" + revision, "", ...highlights.map(s => "- " + s.replace(/\s+/g, " ").trim())] : []),
  ]
  if (!lines.length) return clean
  return clean.replace(statusPattern, line => line + "\n\n<!-- pr-brief -->\n\n" + lines.join("\n") + "\n\n<!-- /pr-brief -->")
}

const swampedUrl = "https://github.com/HermannBjorgvin/swamped"
const legacyFooter = `[Swamped: an agentic workflow for solo maintainers](${swampedUrl})`
const bannerUrl = "https://raw.githubusercontent.com/HermannBjorgvin/swamped/main/assets/reed-bed.svg"
export const statusFooter = `[![Swamped? GitHub review workflow. Runs on your Claude subscription.](${bannerUrl})](${swampedUrl})`
export function withFooter(body: string, showBanner = true) {
  const clean = body.replaceAll("\n\n" + legacyFooter, "").replaceAll("\n\n" + statusFooter, "")
  if (!showBanner) return clean
  // Failure and reply records must remain terminal for their state readers.
  const terminal = /\n<!-- swamped-failure-v1 [A-Za-z0-9+/=]+ -->\n<!-- \/swamped-error -->(?:\n<!-- review-replies-v1 [A-Za-z0-9+/=]+ -->)?$|\n<!-- review-replies-v1 [A-Za-z0-9+/=]+ -->$/.exec(clean)
  const at = terminal?.index ?? clean.length
  return clean.slice(0, at) + "\n\n" + statusFooter + clean.slice(at)
}
