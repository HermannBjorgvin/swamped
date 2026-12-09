import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, mkdir, writeFile, symlink, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { SDKMessage, PreToolUseHookInput } from "@anthropic-ai/claude-agent-sdk"
import { consume, runModel, ModelFailure, modelOptions, readBoundary, toolPermission } from "./claude.ts"

async function* stream(events: unknown[], crash = false) {
  for (const event of events) yield event as SDKMessage
  if (crash) throw Error("secret raw process output")
}

test("SDK consumes structured output only and sanitizes stream errors", async () => {
  assert.deepEqual(await consume("intake", stream([
    { type: "assistant", message: { content: "not the output" } },
    { type: "result", subtype: "success", is_error: false, structured_output: { safe: true } },
  ])), { safe: true })
  await assert.rejects(consume("intake", stream([{ type: "result", subtype: "success", is_error: false }])),
    (e: unknown) => e instanceof ModelFailure && e.failure.category === "invalid_output")
  for (const crash of [false, true]) {
    await assert.rejects(consume("claude", stream([
      { type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: Date.now() / 1000 + 3600 } },
      { type: "result", subtype: "success", is_error: true, api_error_status: 429, result: "secret raw process output" },
    ], crash)), (e: unknown) => {
      assert.ok(e instanceof ModelFailure)
      assert.equal(e.failure.category, "rate_limit")
      assert.ok(e.failure.resetAt)
      assert.doesNotMatch(JSON.stringify(e) + e.message, /secret raw/)
      return true
    })
  }
  await assert.rejects(consume("late", stream([], true)), (e: unknown) =>
    e instanceof ModelFailure && e.failure.category === "unknown" && !e.message.includes("secret"))
})

test("every tool call passes a native PreToolUse boundary, including auto-approved reads", async t => {
  const root = await mkdtemp(join(tmpdir(), "swamped-permissions-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const cwd = join(root, ".swamped")
  await mkdir(join(cwd, ".review/source/head"), { recursive: true })
  for (const path of [".review/input.json", ".review/replies.json", ".review/late-replies.json",
    ".review/source/head/code.ts", "reply-prompt.md", "intake-prompt.md", "review-prompt.md"])
    await writeFile(join(cwd, path), "fixture")
  await writeFile(join(root, "CLAUDE.md"), "trusted policy")
  await writeFile(join(root, "secret"), "secret")
  await symlink(join(root, "secret"), join(cwd, ".review/escape"))
  const permit = toolPermission("claude", cwd)
  for (const path of [".review/input.json", ".review/source/head/code.ts", "../CLAUDE.md", "review-prompt.md"])
    assert.equal((await permit("Read", { file_path: path })).behavior, "allow")
  for (const path of ["../secret", ".review/escape", "/etc/passwd", ".review/missing"])
    assert.equal((await permit("Read", { file_path: path })).behavior, "deny")
  for (const tool of ["Bash", "Write", "Agent", "WebFetch", "mcp__anything"])
    assert.equal((await permit(tool, {})).behavior, "deny")
  for (const pattern of ["../../secret", "/etc/*", "**/../*", "..\\secret"])
    assert.equal((await permit("Glob", { path: ".review", pattern })).behavior, "deny")
  assert.equal((await permit("Glob", { path: ".review/source", pattern: "**/*.ts" })).behavior, "allow")
  assert.equal((await permit("Grep", { path: ".review", glob: "../../*", pattern: "token" })).behavior, "deny")
  for (const stage of ["triage", "late"] as const)
    assert.equal((await toolPermission(stage, cwd)("Read", { file_path: ".review/source/head/code.ts" })).behavior, "deny")
  const hook = readBoundary("claude", cwd)
  const input = { hook_event_name: "PreToolUse", tool_name: "Read", tool_input: { file_path: "../secret" } } as PreToolUseHookInput
  const result = await hook(input, "tool-1", { signal: new AbortController().signal })
  assert.ok("hookSpecificOutput" in result)
  assert.equal(result.hookSpecificOutput?.hookEventName, "PreToolUse")
  if (result.hookSpecificOutput?.hookEventName === "PreToolUse") assert.equal(result.hookSpecificOutput.permissionDecision, "deny")
})

test("SDK child has no GitHub credentials, project settings, connectors or shell tools", () => {
  const old = process.env.GH_TOKEN
  process.env.GH_TOKEN = "must-not-reach-model"
  try {
    const options = modelOptions("claude")
    assert.equal(options.env?.GH_TOKEN, undefined)
    assert.equal(options.env?.GITHUB_TOKEN, undefined)
    assert.equal(options.env?.GITHUB_ENV, undefined)
    assert.deepEqual(options.settingSources, [])
    assert.deepEqual(options.mcpServers, {})
    assert.equal(options.strictMcpConfig, true)
    assert.equal(options.persistSession, false)
    assert.equal(options.hooks?.PreToolUse?.length, 1)
    assert.deepEqual(options.tools, ["Read", "Glob", "Grep", "StructuredOutput"])
  } finally {
    if (old === undefined) delete process.env.GH_TOKEN
    else process.env.GH_TOKEN = old
  }
})

test("only confirmed service failures receive one additional SDK attempt", async () => {
  const old = process.env.CLAUDE_CODE_OAUTH_TOKEN
  process.env.CLAUDE_CODE_OAUTH_TOKEN = "fixture-token"
  try {
    for (const [status, expected] of [[401, 1], [429, 1], [500, 2]] as const) {
      let calls = 0
      await assert.rejects(runModel("intake", () => {
        calls++
        return stream([{ type: "result", subtype: "success", is_error: true, api_error_status: status }])
      }), ModelFailure)
      assert.equal(calls, expected)
    }
    let calls = 0
    const value = await runModel("intake", () => {
      calls++
      return calls === 1 ? stream([{ type: "result", subtype: "success", is_error: true, api_error_status: 529 }])
        : stream([{ type: "result", subtype: "success", is_error: false, structured_output: { recovered: true } }])
    })
    assert.deepEqual(value, { recovered: true })
    assert.equal(calls, 2)
  } finally {
    if (old === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN
    else process.env.CLAUDE_CODE_OAUTH_TOKEN = old
  }
})

test("typed assistant errors are diagnostic; a later successful result wins", async () => {
  await assert.rejects(consume("claude", stream([
    { type: "assistant", error: "authentication_failed", message: { content: "private" } },
    { type: "result", subtype: "error_during_execution", is_error: true },
  ])), (e: unknown) => e instanceof ModelFailure && e.failure.category === "authentication")
  assert.deepEqual(await consume("claude", stream([
    { type: "assistant", error: "server_error" },
    { type: "result", subtype: "success", is_error: false, structured_output: {} },
  ])), {})
})
