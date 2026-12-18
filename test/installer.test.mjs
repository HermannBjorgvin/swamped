import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { syncBuiltinESMExports } from "node:module"
import childProcess from "node:child_process"
import { install } from "../cli/install.mjs"

test("init, doctor and pin-only update against a simulated GitHub CLI", async t => {
  const cwd = process.cwd()
  const scratch = mkdtempSync(join(tmpdir(), "swamped-setup-"))
  process.chdir(scratch)
  const caller = ".github/workflows/pr-review-assistant.yml"
  const relay = ".github/workflows/pr-review-signal.yml"
  const files = {}, vars = {}, writes = []
  let sha = "a".repeat(40), policy, quiet, secret = false, hasRelease = false
  const permissions = { default_workflow_permissions: "read", can_approve_pull_request_reviews: false }
  const run = t.mock.method(childProcess, "spawnSync", (bin, args, options) => {
    const ok = value => ({ status: 0, stdout: typeof value === "string" ? value : JSON.stringify(value) })
    const absent = { status: 1, stderr: "gh: Not Found (HTTP 404)" }
    if (bin === "git") return ok(args[0] === "remote" ? "git@github.com:org/project.git" : "")
    assert.equal(bin, "gh")
    if (args[0] === "secret") {
      assert.deepEqual(args, ["secret", "set", "CLAUDE_CODE_OAUTH_TOKEN", "--repo", "org/project"])
      assert.equal(options.stdio, "inherit")
      secret = true
      writes.push("secret")
      return ok("")
    }
    const [, , host, , method, path] = args
    assert.equal(host, "github.com")
    const data = options.input && JSON.parse(options.input)
    if (method !== "GET") writes.push(path)
    if (path === "user") return ok({ login: "maintainer" })
    if (path.endsWith("releases/latest")) return hasRelease ? ok({ tag_name: "v1" }) : absent
    if (path.includes("/commits/")) return ok({ sha })
    if (path === "repos/org/project") return ok({ full_name: "org/project", owner: { type: "Organization" },
      permissions: { admin: true }, default_branch: "main" })
    if (path.endsWith("/actions/permissions")) return ok({ enabled: true })
    if (path.endsWith("permissions/workflow")) {
      if (method === "PUT") Object.assign(permissions, data)
      return ok(permissions)
    }
    if (path.includes("actions/secrets/")) return secret ? ok({ name: "CLAUDE_CODE_OAUTH_TOKEN" }) : absent
    if (path.includes("actions/policies?")) return ok({ policies: policy ? [policy] : [], total_count: policy ? 1 : 0 })
    if (path.endsWith("/policies/1")) return ok(policy)
    if (path.endsWith("/actions/policies") && method === "POST") {
      policy = { id: 1, source_type: "Repository", ...data }
      return ok(policy)
    }
    if (path.includes("environments/")) {
      if (method === "PUT") quiet = { protection_rules: [{ type: "wait_timer", ...data }] }
      return quiet ? ok(quiet) : absent
    }
    if (path.includes("actions/variables")) {
      if (method === "POST") vars[data.name] = data.value
      const name = path.split("/").at(-1)
      return method === "POST" ? ok("") : vars[name] ? ok({ value: vars[name] }) : absent
    }
    if (path.includes("/contents/")) {
      const text = files[path.split("/contents/")[1]]
      return text ? ok({ type: "file", encoding: "base64", content: Buffer.from(text).toString("base64") }) : absent
    }
    assert.fail(path)
  })
  syncBuiltinESMExports()
  t.after(() => { run.mock.restore(); syncBuiltinESMExports(); process.chdir(cwd); rmSync(scratch, { recursive: true, force: true }) })
  const yes = async () => true
  await assert.rejects(install(["init"], yes), /No Swamped release/)
  await install(["init", "--dry-run", "--sha", sha], yes)
  assert.ok(!existsSync(caller))
  hasRelease = true
  files[caller] = "unrelated workflow"
  await assert.rejects(install(["init"], yes), /differs/)
  delete files[caller]
  symlinkSync(tmpdir(), ".github")
  await assert.rejects(install(["init"], yes), /Unsafe/)
  rmSync(".github")
  await install(["init"], async () => false)
  assert.deepEqual(writes, [])
  await install(["init"], yes)
  assert.equal(secret, true)
  assert.deepEqual(policy.conditions.workflow_path.include, [caller])
  assert.ok(policy.rules[0].parameters.allowed_events.includes("issues"))
  assert.equal(vars.SWAMPED_MAINTAINER, "maintainer")
  assert.equal(vars.SWAMPED_AUTO_REVIEW_ALL_PRS, "true")
  assert.deepEqual(permissions, { default_workflow_permissions: "read", can_approve_pull_request_reviews: true })
  const read = path => readFileSync(path, "utf8")
  assert.ok(read(caller).includes("@" + sha))
  files[caller] = read(caller)
  files[relay] = read(relay)
  writeFileSync(relay, files[relay].replaceAll("\n", "\r\n"))
  writes.length = 0
  await install(["doctor"])
  const original = files[caller]
  files[caller] = original.replace("  workflow_run:", "  disabled:")
  await install(["doctor"])
  assert.equal(process.exitCode, 1)
  process.exitCode = 0
  files[caller] = original
  await install(["init"], yes)
  const first = sha
  sha = "b".repeat(40)
  await install(["update"], yes)
  assert.equal(read(caller), files[caller].replace(first, sha))
  policy.conditions.workflow_path.include.push("other.yml")
  policy.rules[0].parameters.allowed_events.shift()
  await assert.rejects(install(["init"], yes), /existing Actions policy.*Missing events include issues/)
  assert.deepEqual(writes, [])
})
