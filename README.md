# PR Intake

![PR Intake — scope decisions and code review for open source maintainers](assets/banner.svg)

PR Intake asks whether an external feature belongs in your project, gives contributors a chance to explain its scope, and reviews the code once those questions are settled. Maintainers answer in ordinary PR comments. The workflow posts findings on changed lines, follows up on replies, and asks a human to merge.

## Install on GitHub.com

1. Copy both files from [examples](examples) into your repository's `.github/workflows/`. Keep the relay filename and workflow name as supplied. Replace `RELEASE_SHA` in the assistant workflow with the full published release commit.
2. Add a repository Actions secret named `CLAUDE_CODE_OAUTH_TOKEN` with your Claude Code setup token. Model calls consume that account's usage. For an organization repository, set the repository variable `PR_INTAKE_MAINTAINER` to the GitHub login of the person who makes feature decisions. Personal repositories default to the owner.
3. Create the repository environment `pr-review-quiet` with a **5 minute wait timer** and no reviewer or custom protection gates. Permit the caller workflow to run its GitHub-hosted jobs and grant the token permissions declared in the example. Optionally enable **Allow GitHub Actions to create and approve pull requests** for formal approval reviews.
4. On the default branch, open **Actions → PR review assistant → Run workflow**. Pick a PR number and **preview**. Inspect the job logs. Choose **publish** on a test PR to check the resulting comments.
5. Set `PR_INTAKE_PILOT_PRS` to a comma-separated list of PR numbers for automatic handling, or set `PR_INTAKE_ENABLED=true` to handle all eligible PRs. After enabling the pilot, reply to its PR and verify the workflow handles the conversation. Existing open PRs can be picked up on their next event or by dispatching them individually.

The default example listens for PR opens, updates, review requests and conversations. To show CI status as well, add your CI workflow display names to the caller's `workflow_run.workflows` list and set `ci_rules` under the job's `with`. Each rule maps a workflow name to a regex matching affected paths, for example `ci_rules: '{"Tests":"."}'`. CI is reported separately from the review verdict. For repos with no matching rule the summary reports CI as inapplicable.

Two more optional workflow inputs are `excluded_prs` (comma- or space-separated PR numbers, including manual dispatch) and `legacy_claude_threads` (default false, allows resolving verified older Claude bot threads). See the [callable workflow](.github/workflows/intake.yml) for the complete interface.

## How reviews work

- One PR per run. Automatic activity shares a five-minute quiet period per PR. Explicit review requests go straight to the per-PR queue. Pushes can refresh an existing assessment without a new full review. A plain-language request retries a review and preserves outstanding scope decisions.
- Haiku classifies replies, Sonnet handles feature and split questions, and Opus reviews code. The engine checks the authenticated author and editor of a reply before accepting decisions. A maintainer's own PR has feature approval by authorship. Authors can explain why changes belong together.
- The read-only analysis job reads a Git diff and separate base/head source trees. Contributor code isn't built or executed. The engine publishes from a separate job with a fresh check of the PR state. That job needs pull-request write permission for reviews and contents write permission to resolve verified threads. The Claude token is used in analysis.
- Incomplete reviews, model failures and stale results lead to a retry notice. The workflow keeps one-day handoff artifacts and conversation checkpoints on the PR itself. Reviews can update their summary, recommend merging, request changes or ask for evidence.

The [root action](action.yml) performs analysis and emits `active`. Its inputs are `pr`, `claude_token` and optionally `trigger`. On an active run it writes `.pr-intake/.review/handoff.json` for the publisher. The [installation example](examples/pr-review-assistant.yml) calls the reusable workflow so permissions, concurrency, quiet period, and publication work together. For direct action use, supply a clean trusted default-branch workspace on Ubuntu, a read-only job token, and the same timeout as the analysis job. The source fetch supports public GitHub.com repos.

## Development and first release

Use Node 24. From `engine/`, run `npm ci --ignore-scripts`, `npm run typecheck` and `npm test`. Tests exercise selection, intake decisions, git source handling, stale reviews, and a full review lifecycle against simulated GitHub data.

For the first release, publish this repository as `HermannBjorgvin/pr-intake`, keep its initial commit SHA for the caller pin, and run the preview and one publish/reply cycle in a test repository. Verify a fork PR, the quiet timer and the no-permissions relay. Then tag that tested commit and publish the release. If listing the action in Marketplace, choose the Marketplace option when drafting the release and confirm the listing name and agreement in GitHub. Use the tested commit SHA for consumer rollouts. Revert the consumer switch commit to roll back.

GitHub documents [reusable workflows and composite actions](https://docs.github.com/en/actions/concepts/workflows-and-actions/reusing-workflow-configurations), [same-repository action references](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax), and [Marketplace publication](https://docs.github.com/en/actions/how-tos/create-and-publish-actions/publish-in-github-marketplace).
