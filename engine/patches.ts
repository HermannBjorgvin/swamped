import type { HookCallback } from "@anthropic-ai/claude-agent-sdk"
import type { FileReadOutput } from "@anthropic-ai/claude-agent-sdk/sdk-tools"
import { writeFile } from "node:fs/promises"
import { basename, resolve } from "node:path"
import type { SourceFile } from "./source.ts"

type Bundle = { source: string; lines: number; paths: string[] }
export type ReviewIndex = { patches: Bundle[]; images: string[] }

// Keep adjacent diffs together within a subsystem. Leave a large diff intact so
// hunk headers and context survive, and let Read page through it.
export async function writePatches(files: SourceFile[]): Promise<ReviewIndex> {
  const patches: Bundle[] = [], images: string[] = []
  let area = "", text = "", paths: string[] = []
  async function flush() {
    if (!paths.length) return
    const source = `patch-${patches.length}.txt`
    await writeFile(resolve(".review", source), text)
    patches.push({ source, lines: text.split("\n").length - 1, paths })
    paths = []
    text = ""
  }
  for (const file of files) {
    const next = file.path.split("/").slice(0, -1).slice(0, 2).join("/")
    const patch = (file.patch || "(No text patch)").replace(/\n?$/, "\n")
    if (next !== area || text.length + patch.length > 36_000) await flush()
    area = next
    paths.push(file.path)
    text += patch
    if (file.binary && /\.(png|jpe?g|gif|webp)$/i.test(file.path))
      images.push(`source/${file.status === "removed" ? "base" : "head"}/${file.path}`)
  }
  await flush()
  return { patches, images }
}

// A successful Read proves delivery, not comprehension. Track the actual
// returned line ranges, never requested ranges, tool starts or model claims.
export function trackReads(index: ReviewIndex, cwd: string) {
  const local = (path: string) => resolve(cwd, ".review", path)
  const pending = new Map(index.patches.map(p => [local(p.source), new Uint8Array(p.lines)]))
  const images = new Set(index.images.map(local))
  // Give the reviewer live progress inside the original session. Only trusted
  // bundle numbers, line offsets and counts are sent back through the hook.
  function progress() {
    const next: string[] = []
    for (const [path, lines] of pending) {
      const offset = lines.indexOf(0) + 1
      next.push(basename(path) + (offset > 1 ? ` from line ${offset}` : ""))
      if (next.length === 5) break
    }
    return `Remaining review inputs: ${pending.size} patch bundles and ${images.size} images.` +
      (next.length ? ` Next unread under .review/: ${next.join(", ")}.` : "")
  }
  const hook: HookCallback = async event => {
    if (event.hook_event_name !== "PostToolUse" || event.tool_name !== "Read") return {}
    const path = (event.tool_input as { file_path?: string })?.file_path
    if (typeof path !== "string") return {}
    const key = resolve(cwd, path)
    const response = event.tool_response as FileReadOutput
    const imageRead = response?.type === "image" && images.delete(key)
    const lines = pending.get(key)
    if (lines && response?.type === "text") {
      const { startLine, numLines } = response.file
      if (Number.isInteger(startLine) && startLine >= 1 && Number.isInteger(numLines) && numLines > 0) {
        lines.fill(1, startLine - 1, startLine - 1 + numLines)
        if (!lines.includes(0)) pending.delete(key)
      }
    }
    if (lines || imageRead || key === local("input.json"))
      return { hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: progress() } }
    return {}
  }
  function report() {
    const missing = index.patches.flatMap((p, i) => pending.has(local(p.source)) ? [i] : [])
    return { bundles: index.patches.length, unreadBundles: missing.length, firstMissing: missing.slice(0, 12),
      images: index.images.length, unreadImages: images.size }
  }
  return { hook, report }
}
