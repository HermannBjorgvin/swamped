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
    Publish --> Comments["Review status brief · linked tagged questions\nCode reviews · verified bot threads resolved"]
    Publish --> CI["GitHub checks reported separately\nMaintainer decides whether to merge"]
```

## Triage on opening

`select.ts` routes new issues, drafts and on-demand PRs through `standalone.ts`. Sonnet gets one bounded metadata file and no contributor checkout. For a PR entering automatic review, the intake node makes the same choices in its existing call. Pushes or CI events that replace the opening event can still pick up triage on first intake.

`triage.ts` fetches candidate titles and existing topical labels. The model can only select supplied identifiers. Trusted code builds escaped links, checks labels again and publishes through the normal handoff. A links-only status is reusable by later intake and never counts as a completed review. Triage does not decide scope, opt a PR into review or change the verdict.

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

`engine/patches.ts` groups adjacent changes by directory in numbered bundles. A review-only Agent SDK `PostToolUse` hook checks returned line ranges for each bundle and successful reads of listed images. The hook reports outstanding bundle numbers, offsets and image counts during this same session. Missing input overrides a claimed completion. Reading everything is necessary but Claude must also confirm its assessment is complete. External test requests remain separate from code coverage. Actions logs include aggregate token usage, turns, stop reason and coverage counts without tool contents.

## State and recovery

`engine/graph.ts` uses LangGraph state for one analysis invocation. One authenticated **Review status** comment presents the code verdict, a short Includes list, consequential Worth noting highlights, and links under Open questions. Scope questions live in separate comments tagging the decision maker; findings live inline or in the formal review body. Resolved questions disappear from the brief; the original questions and replies remain as conversation history. CI remains in GitHub's checks panel and does not determine the code verdict.

Hidden state in the status holds durable intake decisions, handled reply versions and a failure record. Question markers prevent duplicate posts; a question timestamp prevents replies to an earlier question from approving a replacement. Legacy project-named status comments and standalone intake records remain readable and are migrated in place. Implementation questions go to the author first; nonblocking preferences do not need maintainer arbitration. Formal question reviews contain the author mention and questions without repeating the waiting status. Other formal reviews contain the decision, recipient and any top-level findings; a hidden marker identifies the review and its base revision without a visible heading or commit hash. Legacy review headings remain readable. Top-level findings in the latest formal review require a disposition on follow-up, just like inline threads. Each GitHub event reloads that state; there is no database, scheduled sweep, or suspended runner. This is application state, not a LangGraph checkpoint or a saved Claude session.

`engine/failure.ts` reads protocol fields, never error prose. For service errors or invalid structured output, Haiku retries up to three times on both reply passes. Sonnet retries intake once. Code review has one Opus session with no turn cap. It either finishes or reports an incomplete review. A new request starts from scratch. Sanitized diagnostics distinguish missing output, SDK structured-output retry exhaustion, schema errors, reply-ID coverage errors and inconsistent reply decisions. The final failure records the attempt count; raw model output and validation messages are not logged. Quota, authentication and unknown errors stop analysis. A reliable future quota reset suppresses model calls on that PR until the reset; the next eligible event can retry. No timer schedules a retry. Without a reset time, ask for another review when ready.

The publisher keeps decisions and replies pending on failure, preserves earlier findings, marks the summary **Review incomplete** with a short reason and posts a separate, untagged error report with a run link and optional retry instructions. Humour belongs only in that separate report. Incomplete assessments do not create formal reviews or publish partial findings. Failed analysis never approves or resolves threads. Infrastructure failures use the separate workflow notifier. Publication rechecks the live head/base and discussion without fetching the source again.

## Trust boundary

- `engine/source.ts` fetches exact commits and uses the merge base for diffs. No PR scripts, hooks, filters or submodules run. Symlinks are checked out as text.
- `engine/claude.ts` sends Haiku the reply classifier instructions as the system prompt and the conversation as a JSON user message. Haiku can only call StructuredOutput. Intake and code review also have Read, Glob and Grep. A native `PreToolUse` hook checks every call; the permission callback applies the same policy. Only supplied review inputs, source and trusted default-branch guidance are readable. Contributor instructions are data.
- SDK processes receive an explicit environment allowlist without GitHub tokens or Actions command-file paths. Project/user settings, plugins, skills and external MCP servers are disabled. Claude transcripts are not persisted.
- `engine/publish.ts` is deterministic. It validates freshness and existing findings, adds Conventional Comments labels, and publishes with a separate job token. CI does not determine the code verdict.

## Testing the action on itself

Swamped's `pr-review-assistant.yml` calls a pinned published release and follows all eligible PRs. `pr-review-signal.yml` relays inline discussion. The repository needs its Claude token secret and `pr-review-quiet` environment configured before automatic runs can work.

A PR changes the candidate code tested by `test.yml`. Automatic review still executes trusted base-branch configuration and the pinned release; opening the PR does **not** execute its new agent code with secrets.

`preview-candidate.yml` provides an explicit repository-owner preview of a trusted candidate commit that is the head of a branch in this repository, using a read-only GitHub token and no publication. It must first exist on the default branch before GitHub can dispatch it. After reviewing and pushing a candidate, dispatch with its full commit SHA and one PR number. Inspect the preview, then update the self-use pin to the tested release. A fork's head is never automatically selected as executable workflow code.
