# How Swamped runs

GitHub Actions owns event delivery, the five-minute quiet period, per-PR queuing and token permissions. LangGraph owns the analysis flow. The official Claude Agent SDK supplies the model loop and read-only tools.

```mermaid
flowchart TD
    Events["🐬 PR events · comments · review relay · manual request"] --> Select["intake.yml + engine/select.ts\nEligibility and opt-in"]
    Select --> Quiet["pr-review-quiet\nFive quiet minutes for automatic events"]
    Quiet --> Queue["pr-review-one.yml\nQueue per PR"]
    Queue --> Analyze["Read-only job\naction.yml → engine/run.ts → graph.ts"]
    Analyze --> Handoff["Validated handoff artifact\nNo transcripts or credentials"]
    Handoff --> Publish["Separate write job\nrun.ts → publish.ts\nNo model or Claude token"]
    Publish --> Comments["Intake question · code review · summary\nVerified bot threads resolved"]
    Publish --> CI["GitHub checks reported separately\nMaintainer decides whether to merge"]
```

## Analysis graph

```mermaid
flowchart TD
    Load["🐬 load\nGitHub snapshot + exact Git checkout"] --> Eligible{"Active and inputs complete?"}
    Eligible -->|Closed or draft| End["End"]
    Eligible -->|Missing input| Validate
    Eligible -->|Yes| Cooldown{"Known quota reset still ahead?"}
    Cooldown -->|Yes| Validate
    Cooldown -->|No| Replies{"Pending replies?"}
    Replies -->|Yes| Interpret["interpret_replies\nHaiku · low · 4 turns"]
    Replies -->|No| Choose
    Interpret --> Choose["choose_work\nReview request or relevant new input?"]
    Choose -->|No| Validate
    Choose -->|Yes, changed scope| Scope["assess_scope\nSonnet · low · 10 turns"]
    Choose -->|Yes, existing scope| Decisions
    Scope --> Decisions["apply_decisions\nAuthenticated maintainer and author decisions"]
    Decisions -->|Waiting for an answer| Validate
    Decisions -->|Ready| Review["review_code\nOpus · medium · job timeout"]
    Review --> Validate["validate\nRecheck commits, discussion and decisions"]
    Validate -->|Late meaningful replies| Late["check_late_replies\nHaiku · low · 4 turns"]
    Validate -->|No late input| Finish
    Late --> Finish["finish\nSafe handoff or stale-result rejection"]
    Interpret -.-> Failure["Model failure\nSanitized SDK category"]
    Scope -.-> Failure
    Review -.-> Failure
    Late -.-> Failure
    Failure --> Validate
```

Model aliases follow the operator's available Claude models. `engine/claude.ts` sets the model, effort and limits. An intake hold never becomes a code review just because somebody asks for one.

## State and recovery

`engine/graph.ts` uses LangGraph state for one analysis invocation. The authenticated bot comments hold durable intake decisions, handled reply versions and a failure record. Each GitHub event reloads that state; there is no database, scheduled sweep, or suspended runner. This is application state, not a LangGraph checkpoint or a saved Claude session.

`engine/failure.ts` reads protocol fields, never error prose. One confirmed service error gets one retry. Quota, authentication and unknown errors stop analysis. A reliable future quota reset suppresses model calls on that PR until the reset; the next eligible event can retry. No timer schedules a retry. Without a reset time, ask for another review when ready.

The publisher keeps decisions and replies pending on failure, preserves earlier findings, marks the summary **Review incomplete** and mentions the maintainer with a run link. Failed analysis never approves or resolves threads. Infrastructure failures use the separate workflow notifier. Publication rechecks the live head/base and discussion without fetching the source again.

## Trust boundary

- `engine/source.ts` fetches exact commits and uses the merge base for diffs. No PR scripts, hooks, filters or submodules run. Symlinks are checked out as text.
- `engine/claude.ts` exposes Read, Glob and Grep plus structured output. A native `PreToolUse` hook checks every call; the permission callback applies the same policy. Only supplied review inputs, source and trusted default-branch guidance are readable. Contributor instructions are data.
- SDK processes receive an explicit environment allowlist without GitHub tokens or Actions command-file paths. Project/user settings, plugins, skills and external MCP servers are disabled. Claude transcripts are not persisted.
- `engine/publish.ts` is deterministic. It validates freshness and existing findings, adds Conventional Comments labels, and publishes with a separate job token. CI does not determine the code verdict.

## Testing the action on itself

Swamped's `pr-review-assistant.yml` calls a pinned published release and follows all eligible PRs. `pr-review-signal.yml` relays inline discussion. The repository needs its Claude token secret and `pr-review-quiet` environment configured before automatic runs can work.

A PR changes the candidate code tested by `test.yml`. Automatic review still executes trusted base-branch configuration and the pinned release; opening the PR does **not** execute its new agent code with secrets.

`preview-candidate.yml` provides an explicit repository-owner preview of a trusted candidate commit that is the head of a branch in this repository, using a read-only GitHub token and no publication. It must first exist on the default branch before GitHub can dispatch it. After reviewing and pushing a candidate, dispatch with its full commit SHA and one PR number. Inspect the preview, then update the self-use pin to the tested release. A fork's head is never automatically selected as executable workflow code.
