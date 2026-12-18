#!/usr/bin/env node
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { realpathSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { parseArgs } from "node:util"
import { createInterface } from "node:readline/promises"

const usage = "swamped init | doctor | update [--dry-run] [--sha FULL_COMMIT]"
const directory = ".github/workflows"
const caller = directory + "/pr-review-assistant.yml"
const relay = directory + "/pr-review-signal.yml"
const events = ["issues", "pull_request_target", "issue_comment", "workflow_run", "workflow_dispatch"]
const pin = /^[ \t]*uses:[ \t]+HermannBjorgvin\/swamped\/\.github\/workflows\/intake\.yml@([a-f\d]{40})[ \t]*(?:#.*)?$/gm
const triggers = text => events.every(event => new RegExp("^  " + event + ":", "m").test(text))
const ready = text => /^      discussions: read\s*$/m.test(text) && /^      issues: write\s*$/m.test(text) &&
  /^  issues:\s*types: \[opened\]\s*$/m.test(text)
const normalize = text => text.replaceAll("\r\n", "\n").trimEnd()
const example = path => readFileSync(new URL("../examples/" + path.split("/").pop(), import.meta.url), "utf8")
function remote(root, path) {
  const file = api(root + "/contents/" + path, "GET", undefined, true)
  if (!file) return
  if (file.type !== "file" || file.encoding !== "base64") throw Error("Check the remote workflow " + path)
  return Buffer.from(file.content, "base64").toString()
}
const upstream = "repos/HermannBjorgvin/swamped"
const secret = "CLAUDE_CODE_OAUTH_TOKEN"
const env = { ...process.env, GH_HOST: "github.com", GH_PAGER: "cat" }
delete env.GH_REPO

function execute(binary, args, input, optional = false) {
  const result = spawnSync(binary, args, { encoding: "utf8", input, env })
  if (result.error) throw result.error
  if (result.status !== 0) {
    if (optional && /HTTP 404\b/.test(result.stderr)) return null
    throw Error(result.stderr.trim() || `${binary} failed`)
  }
  return result.stdout.trim()
}
function api(path, method = "GET", data, optional = false) {
  const args = ["api", "--hostname", "github.com", "--method", method, path]
  if (data) args.push("--input", "-")
  const out = execute("gh", args, JSON.stringify(data), optional)
  return out ? JSON.parse(out) : null
}
function ask(question) {
  if (!process.stdin.isTTY) throw Error("Use an interactive terminal to apply changes, or pass --dry-run.")
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  return rl.question(question + " [y/N] ").then(s => /^y(es)?$/i.test(s.trim())).finally(() => rl.close())
}

function target() {
  if (execute("git", ["rev-parse", "--show-prefix"])) throw Error("Run this from the repository root.")
  const url = execute("git", ["remote", "get-url", "origin"])
  const repo = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w-]+\/[\w.-]+?)(?:\.git)?$/i.exec(url)?.[1]
  if (!repo) throw Error("Expected a GitHub.com origin.")
  const info = api("repos/" + repo)
  if (info.private || !info.permissions?.admin) throw Error("Swamped setup requires a public repository and admin access.")
  return info
}
function release(sha) {
  if (sha && !/^[a-f\d]{40}$/.test(sha)) throw Error("Supply a full lowercase commit SHA.")
  const ref = sha || api(upstream + "/releases/latest", "GET", undefined, true)?.tag_name
  if (!ref) throw Error("No Swamped release yet. Pass --sha with a trusted full Swamped commit.")
  const commit = api(upstream + "/commits/" + encodeURIComponent(ref)).sha
  if (!/^[a-f\d]{40}$/.test(commit) || (sha && sha !== commit)) throw Error("Unexpected release commit.")
  return commit
}

function files(root, command, sha) {
  for (const path of [".github", directory, caller, relay]) {
    const stat = lstatSync(path, { throwIfNoEntry: false })
    if (stat && (stat.isSymbolicLink() || (path.endsWith(".yml") ? !stat.isFile() || stat.nlink !== 1 : !stat.isDirectory())))
      throw Error("Unsafe installation path " + path)
  }
  const changes = []
  for (const path of [caller, relay]) {
    const template = example(path)
    const current = lstatSync(path, { throwIfNoEntry: false }) ? readFileSync(path, "utf8") : undefined
    const published = remote(root, path)
    if (published !== undefined && (current === undefined || normalize(current) !== normalize(published)))
      throw Error("Local workflow differs from GitHub's default branch. Check " + path)
    if (current === undefined) {
      changes.push({ path, text: template.replace("RELEASE_SHA", sha), create: true })
    } else if (path === relay) {
      if (normalize(current) !== normalize(template)) throw Error("Custom conversation relay found. Compare with examples before installing.")
    } else {
      const matches = [...current.matchAll(pin)]
      if (matches.length !== 1) throw Error("Expected one pinned Swamped caller in " + path)
      if (!triggers(current) || !ready(current))
        throw Error("Caller triggers or permissions are missing. Follow the migration steps in SETUP.md to preserve custom settings.")
      if (matches[0][1] !== sha) {
        if (command !== "update") throw Error("A different pin is installed. Use swamped update.")
        changes.push({ path, text: current.replace(pin, line => line.replace(matches[0][1], sha)) })
      }
    }
  }
  return changes
}

function inspect(root, organization) {
  const get = path => api(root + path, "GET", undefined, true)
  if (!api(root + "/actions/permissions").enabled) throw Error("GitHub Actions is disabled in this repository.")
  const permissions = api(root + "/actions/permissions/workflow")
  const quiet = get("/environments/pr-review-quiet")
  const rules = quiet?.protection_rules || []
  if (quiet && (!rules.some(r => r.type === "wait_timer" && r.wait_timer === 5) ||
    rules.some(r => ["required_reviewers", "custom_deployment_protection_rule"].includes(r.type))))
    throw Error("Existing pr-review-quiet has a different timer or protection rules. Check it manually.")
  const list = api(root + "/actions/policies?per_page=100")
  if (list.total_count > list.policies.length) throw Error("Review inherited Actions policies manually.")
  let covered = false
  for (const entry of list.policies.filter(p => p.enforcement === "active")) {
    if (entry.source_type !== "Repository") throw Error("Check inherited Actions policies with your administrator.")
    const p = api(root + "/actions/policies/" + entry.id)
    const paths = p.conditions?.workflow_path
    for (const rule of p.rules.filter(r => r.type === "restrict_action_events")) {
      if (paths && !paths.include.includes(caller) && !paths.include.some(s => /[*?\[]/.test(s))) continue
      const missing = events.filter(e => !rule.parameters.allowed_events.includes(e))
      if (!paths?.include.includes(caller) || paths.exclude?.length || missing.length)
        throw Error("Review existing Actions policy " + p.name + " for " + caller +
          (missing.length ? ". Missing events include " + missing.join(", ") : ". Check workflow path restrictions."))
      covered = true
    }
  }
  return { permissions, quiet, covered, hasSecret: !!get("/actions/secrets/" + secret),
    auto: get("/actions/variables/SWAMPED_AUTO_REVIEW_ALL_PRS"),
    maintainer: organization && !get("/actions/variables/SWAMPED_MAINTAINER") }
}

export async function install(args, confirm = ask) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    "dry-run": { type: "boolean" }, sha: { type: "string" }, help: { type: "boolean", short: "h" },
  } })
  if (values.help || !positionals.length) return console.log(usage)
  const [command] = positionals
  if (positionals.length !== 1 || !["init", "update", "doctor"].includes(command)) throw Error(usage)
  const repo = target()
  const root = "repos/" + repo.full_name
  console.log("Repository", repo.full_name)
  const org = repo.owner.type === "Organization"
  const state = inspect(root, org)
  if (command === "doctor") {
    let ok = true
    const check = (label, present) => { console.log(present ? "OK" : "Missing", label); if (!present) ok = false }
    const assistant = remote(root, caller) || ""
    check("Pinned caller on " + repo.default_branch, [...assistant.matchAll(pin)].length === 1)
    check("Caller event triggers", triggers(assistant))
    check("Issue trigger and permissions", ready(assistant))
    check("Conversation relay", normalize(remote(root, relay) || "") === normalize(example(relay)))
    check("Five-minute timer", state.quiet)
    check("Workflow event policy", state.covered)
    check(secret, state.hasSecret)
    if (org) check("Organization maintainer", !state.maintainer)
    console.log("Bot approvals", state.permissions.can_approve_pull_request_reviews ? "enabled" : "optional, disabled")
    if (!ok) process.exitCode = 1
    return
  }

  const sha = release(values.sha)
  const changes = files(root, command, sha)
  console.log("Swamped revision", sha)
  for (const change of changes) console.log(change.create ? "Create" : "Update pin in", change.path)
  if (!state.quiet) console.log("Create pr-review-quiet with a five-minute timer")
  if (!state.covered) console.log("Allow these events on the caller only", events.join(", "))
  if (!state.hasSecret) console.log("Configure", secret, "through gh")
  const login = state.maintainer && api("user").login
  if (login) console.log("Set SWAMPED_MAINTAINER to", login)
  if (values["dry-run"] || !await confirm("Apply this plan?")) return
  if (!state.hasSecret) {
    console.log("Paste the output of claude setup-token into the GitHub CLI prompt.")
    const result = spawnSync("gh", ["secret", "set", secret, "--repo", repo.full_name], { stdio: "inherit", env })
    if (result.status !== 0) throw Error("GitHub CLI could not store the secret.")
  }
  if (!state.quiet) api(root + "/environments/pr-review-quiet", "PUT", { wait_timer: 5 })
  if (!state.covered) api(root + "/actions/policies", "POST", {
    name: "Swamped PR review events", enforcement: "active",
    conditions: { workflow_path: { include: [caller], exclude: [] } },
    rules: [{ type: "restrict_action_events", parameters: { allowed_events: events } }],
  })
  const variable = (name, value) => api(root + "/actions/variables", "POST", { name, value })
  if (login) variable("SWAMPED_MAINTAINER", login)
  if (command === "init" && !state.auto && await confirm("Automatically review all eligible PRs? On-demand review still includes triage."))
    variable("SWAMPED_AUTO_REVIEW_ALL_PRS", "true")
  if (command === "init" && !state.permissions.can_approve_pull_request_reviews &&
    await confirm("Allow all GitHub Actions in this repository to create and approve PRs?"))
    api(root + "/actions/permissions/workflow", "PUT", { default_workflow_permissions: state.permissions.default_workflow_permissions,
      can_approve_pull_request_reviews: true })
  mkdirSync(directory, { recursive: true })
  for (const change of changes) writeFileSync(change.path, change.text, { flag: change.create ? "wx" : "w" })
  const verified = inspect(root, org)
  if (!verified.hasSecret || !verified.covered || !verified.quiet || verified.maintainer) throw Error("Setup incomplete. Run swamped doctor.")
  console.log("Settings verified. Review and commit the workflows, then run swamped doctor after merging.")
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) install(process.argv.slice(2)).catch(error => {
  console.error(error.code === "ENOENT" ? "Install Git and GitHub CLI and run gh auth login." : error.message)
  process.exitCode = 1
})
