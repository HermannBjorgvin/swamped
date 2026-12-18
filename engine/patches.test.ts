import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { resolve } from "node:path"
import type { HookCallback, PostToolUseHookInput, SDKMessage } from "@anthropic-ai/claude-agent-sdk"
import { writePatches } from "./patches.ts"
import { runModel } from "./claude.ts"
import { assessment, verdict } from "./verdict.ts"

test("one fresh reviewer must receive whole bundles and supported images", async t => {
  const old = process.cwd(), token = process.env.CLAUDE_CODE_OAUTH_TOKEN
  const root = await mkdtemp(resolve(tmpdir(), "swamped-patches-"))
  t.after(async () => {
    process.chdir(old)
    if (token === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN
    else process.env.CLAUDE_CODE_OAUTH_TOKEN = token
    await rm(root, { recursive: true, force: true })
  })
  process.chdir(root)
  process.env.CLAUDE_CODE_OAUTH_TOKEN = "fixture"
  await mkdir(".review")
  const files = ["src/a", "src/b", "src/c", "docs/after.png", "docs/before.jpg"].map((path, i) => ({
    path, status: i === 4 ? "removed" : "added", binary: i >= 3,
    patch: i === 2 ? "+big\n".repeat(8000) : `diff --git ${path}\n+change\n`,
  }))
  const index = await writePatches(files)
  assert.deepEqual(index.images, ["source/head/docs/after.png", "source/base/docs/before.jpg"])
  assert.deepEqual(index.patches.map(p => p.lines), [4, 8000, 4])
  assert.deepEqual(index.patches.flatMap(p => p.paths), files.map(f => f.path))
  const text = await Promise.all(index.patches.map(p => readFile(".review/" + p.source, "utf8")))
  assert.equal(text.join(""), files.map(f => f.patch).join(""))
  await writeFile(".review/input.json", JSON.stringify(index))
  const logs: string[] = []
  t.mock.method(console, "log", (line: string) => logs.push(line))
  const result = { complete: true, summary: "private summary", findings: [
    { status: "needs_evidence", detail: "Check the display.", thread: "", path: "", line: 0 },
  ] }
  async function review(gap: "lines" | "image" | "none" | "declined") {
    return assessment.parse(await runModel("claude", async function* ({ options }) {
      assert.equal(options?.maxTurns, undefined)
      assert.equal(options?.resume, undefined)
      assert.equal(options?.persistSession, false)
      const hook: HookCallback = options!.hooks!.PostToolUse![0].hooks[0]
      async function read(path: string, startLine = 1, numLines = 4, type = "text") {
        const response = await hook({ hook_event_name: "PostToolUse", tool_name: "Read", tool_input: { file_path: path },
          tool_response: { type, file: { startLine, numLines } } } as PostToolUseHookInput,
        "tool", { signal: new AbortController().signal })
        if ("hookSpecificOutput" in response && response.hookSpecificOutput?.hookEventName === "PostToolUse")
          return response.hookSpecificOutput.additionalContext
      }
      assert.match((await read(".review/input.json"))!, /3 patch bundles and 2 images/)
      assert.match((await read(".review/patch-0.txt"))!, /Next unread under .review\/: patch-1.txt/)
      await read(".review/patch-1.txt", 4001, 4000)
      await read(".review/patch-1.txt", 4001, 4000)
      await read(".review/source/head/patch-1.txt", 1, 8000)
      const partial = gap === "lines" || gap === "declined"
      const progress = await read(resolve(".review/patch-1.txt"), 1, partial ? 3999 : 4000)
      if (partial) assert.match(progress!, /patch-1.txt from line 4000/)
      else assert.doesNotMatch(progress!, /patch-1.txt/)
      await read(".review/patch-2.txt")
      for (const image of index.images) await read(".review/" + image, 1, 1, gap === "image" ? "text" : "image")
      yield { type: "result", subtype: "success", is_error: false, num_turns: 25,
        usage: { input_tokens: 111, output_tokens: 222 }, stop_reason: "secret",
        structured_output: { ...result, complete: gap !== "declined" } } as unknown as SDKMessage
    }))
  }
  const input = { active: true, sha: "abc", ci: "passed" as const, gaps: [], threads: [] }
  assert.equal(verdict(input, await review("none")), "Waiting for author")
  for (const gap of ["lines", "image", "declined"] as const) {
    const actual = await review(gap)
    assert.equal(actual.complete, false)
    if (gap === "declined") assert.equal(actual.summary, result.summary)
    else assert.deepEqual(actual.findings, [])
  }
  assert.match(logs.join("\n"), /"turns":25.*"input":111.*"output":222/)
  assert.match(logs.join("\n"), /"firstMissing":\[1\]/)
  assert.doesNotMatch(logs.join("\n"), /secret|private summary|after\.png|fixture/)
})
