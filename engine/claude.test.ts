import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, mkdir, writeFile, symlink, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { SDKMessage, PreToolUseHookInput } from "@anthropic-ai/claude-agent-sdk"
import { z } from "zod"
import type { Failure, ModelStage } from "./failure.ts"
import { decisions, type Reply } from "./replies.ts"
import { consume, runModel, ModelFailure, validatedModel, claude, modelOptions, readBoundary, toolPermission } from "./claude.ts"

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
  for (const stage of ["triage", "late", "discovery"] as const) {
    const classify = toolPermission(stage, cwd)
    assert.deepEqual(modelOptions(stage).tools, ["StructuredOutput"])
    assert.equal((await classify("StructuredOutput", {})).behavior, "allow")
    for (const tool of ["Read", "Glob", "Grep", "Bash"])
      assert.equal((await classify(tool, { file_path: ".review/replies.json", path: ".review" })).behavior, "deny")
  }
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

test("denial diagnostics expose only known tool names", async t => {
  const logs: string[] = []
  t.mock.method(console, "log", (message: string) => logs.push(message))
  const denied = ["Read", "private-tool"].map(tool_name => ({ tool_name, tool_input: { body: "private-body" } }))
  await consume("triage", stream([{ type: "result", subtype: "success", permission_denials: denied, structured_output: {} }]))
  assert.match(logs[0], /"deniedTools":\["Read","other"\]/)
  assert.doesNotMatch(logs[0], /private/)
})

test("Haiku receives replies directly and shares four attempts across SDK and validation failures", async t => {
  const cwd = process.cwd()
  const dir = await mkdtemp(join(tmpdir(), "swamped-replies-"))
  process.chdir(dir)
  t.after(async () => { process.chdir(cwd); await rm(dir, { recursive: true }) })
  await mkdir(".review")
  const body = "*Posted by an agent with input from me*\n\nPlease review again"
  const input = JSON.stringify({ previous: "private-content", replies: [{ id: "message", body }] })
  await writeFile(".review/replies.json", input)
  await writeFile(".review/late-replies.json", JSON.stringify({ replies: [{ id: "late", body }] }))
  const old = process.env.CLAUDE_CODE_OAUTH_TOKEN
  process.env.CLAUDE_CODE_OAUTH_TOKEN = "fixture-token"
  const logs: string[] = []
  t.mock.method(console, "warn", (message: string) => logs.push(message))
  const success = { type: "result", subtype: "success", is_error: false, structured_output: { ok: true } }
  const missing = { type: "result", subtype: "success", is_error: false, result: "private-content @someone" }
  const schema = z.object({ ok: z.literal(true) }).strict()
  async function scenario(events: unknown[], expectedCalls: number, category?: string, reason?: string) {
    let calls = 0
    const mock = t.mock.method(claude, "run", async (stage: ModelStage, retry?: Failure) => runModel(stage, args => {
      assert.equal(args.prompt, input)
      assert.equal(args.options?.model, "haiku")
      assert.match(args.options?.systemPrompt as string, /top-level replies array/)
      assert.doesNotMatch(args.options?.systemPrompt as string, /private-content/)
      if (retry?.category === "invalid_output") assert.match(args.options?.systemPrompt as string, /previous attempt failed structured-output validation/)
      return stream([events[Math.min(calls++, events.length - 1)]])
    }, retry))
    try {
      if (category) await assert.rejects(validatedModel("triage", value => schema.parse(value)), (e: unknown) => {
        assert.ok(e instanceof ModelFailure)
        assert.equal(e.failure.category, category)
        assert.equal(e.failure.attempts, expectedCalls)
        if (reason) assert.equal(e.failure.reason, reason)
        return true
      })
      else assert.deepEqual(await validatedModel("triage", value => schema.parse(value)), { ok: true })
      assert.equal(calls, expectedCalls)
    } finally { mock.mock.restore() }
  }
  try {
    await runModel("late", args => {
      assert.deepEqual(JSON.parse(args.prompt as string).replies, [{ id: "late", body }])
      assert.deepEqual(args.options?.tools, ["StructuredOutput"])
      return stream([success])
    })
    await scenario([missing, success], 2)
    await scenario([missing, missing, missing, success], 4)
    await scenario([missing], 4, "invalid_output", "missing_structured_output")
    await scenario([{ ...success, structured_output: { private: "private-content @someone" } }, success], 2)
    await scenario([{ ...success, structured_output: {} }], 4, "invalid_output", "schema_validation")
    await scenario([{ type: "result", subtype: "error_max_structured_output_retries", is_error: true }], 4,
      "invalid_output", "structured_output_retries_exhausted")
    await scenario([{ type: "result", is_error: true, api_error_status: 529 }, success], 2)
    // Mixed failures must not multiply retries across layers.
    await scenario([{ type: "result", is_error: true, api_error_status: 529 }, missing, success], 3)
    await scenario([missing, { type: "result", is_error: true, api_error_status: 529 }, missing, missing, success], 4,
      "invalid_output", "missing_structured_output")
    await scenario([missing, { type: "result", is_error: true, api_error_status: 429 }], 2, "rate_limit")
    for (const [status, category] of [[401, "authentication"], [429, "rate_limit"], [400, "unknown"]])
      await scenario([{ type: "result", is_error: true, api_error_status: status }], 1, category as string)
    await scenario([{ type: "result", is_error: true, subtype: "error_max_turns" }], 1, "turn_limit")
    assert.ok(logs.some(line => line.includes('"reason":"schema_validation"')))
    assert.doesNotMatch(logs.join("\n"), /private-content|@someone|fixture-token/)
  } finally {
    if (old === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN
    else process.env.CLAUDE_CODE_OAUTH_TOKEN = old
  }
})

test("reply coverage and inconsistent decisions have distinct diagnostics; programming errors propagate", async t => {
  const reply = { id: "IC_example" } as Reply
  for (const [value, reason] of [
    [{ replies: [] }, "reply_id_coverage"],
    [{ replies: [{ id: reply.id, intent: "progress", feature: "accept", split: "none" }] }, "invalid_reply_decision"],
  ] as const) {
    const mock = t.mock.method(claude, "run", async () => value)
    await assert.rejects(validatedModel("triage", value => decisions(value, [reply])), (e: unknown) => {
      assert.ok(e instanceof ModelFailure)
      assert.equal(e.failure.reason, reason)
      assert.equal(e.failure.attempts, 4)
      return true
    })
    assert.equal(mock.mock.callCount(), 4)
    mock.mock.restore()
  }
  const mock = t.mock.method(claude, "run", async () => ({}))
  await assert.rejects(validatedModel("triage", () => { throw new TypeError("programming defect") }), TypeError)
  assert.equal(mock.mock.callCount(), 1)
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
