# Installing Swamped on GitHub.com

1. Copy both files from [examples](examples) into your repository's `.github/workflows/`. Keep the relay filename and workflow name as supplied. Replace `RELEASE_SHA` in the assistant workflow with the full published release commit.
2. Add a repository Actions secret named `CLAUDE_CODE_OAUTH_TOKEN` with your Claude Code setup token. Model calls consume that account's usage. For an organization repository, set the repository variable `SWAMPED_MAINTAINER` to the GitHub login of the person who makes feature decisions. Personal repositories default to the owner.
3. Create the repository environment `pr-review-quiet` with a **5 minute wait timer** and no reviewer or custom protection gates. Permit the caller workflow to run its GitHub-hosted jobs and grant the token permissions declared in the example. Optionally enable **Allow GitHub Actions to create and approve pull requests** for formal approval reviews.
4. On the default branch, open **Actions → PR review assistant → Run workflow**. Pick a PR number and **preview**. Inspect the job logs. Choose **publish** on a test PR to check the resulting comments.
5. Choose how to start intake:

   - **On demand (default).** The configured maintainer can post a standalone PR conversation comment such as “Please review this PR” or “Could you review this again?” Each request runs intake once, including any outstanding feature or split question. After someone answers, ask again to pick up their reply.
   - **Selected PRs.** Set `SWAMPED_AUTO_REVIEW_PRS` to a comma-separated list of PR numbers to handle their pushes and conversations automatically.
   - **All eligible PRs.** Set `SWAMPED_AUTO_REVIEW_ALL_PRS=true`. Existing open PRs enter on their next event or a manual request.

Swamped reports the checks and commit statuses GitHub shows on the PR's current head, including external CI. It also checks for fork workflows awaiting maintainer approval. CI is informational and does not affect the review verdict. Each review refreshes the summary. To refresh it as soon as a CI workflow completes, add its display name to the caller's `workflow_run.workflows` list. The caller needs `checks: read`, `statuses: read` and `actions: read`.

Two more optional workflow inputs are `excluded_prs` (PR numbers to skip, including comment requests and manual dispatch) and `resolve_legacy_claude_threads` (default false, allows resolving verified older Claude bot threads). See the [callable workflow](.github/workflows/intake.yml) for the complete interface.

The [root action](action.yml) performs analysis and emits `active`. Its inputs are `pr`, `claude_token` and optionally `trigger`. On an active run it writes `.swamped/.review/handoff.json` for the publisher. The [installation example](examples/pr-review-assistant.yml) calls the reusable workflow so permissions, concurrency, quiet period, and publication work together. For direct action use, supply a clean trusted default-branch workspace on Ubuntu, a read-only job token, and the same timeout as the analysis job. The source fetch supports public GitHub.com repos.

## Development and first release

Use Node 24. From `engine/`, run `npm ci --ignore-scripts`, `npm run typecheck` and `npm test`. Tests exercise selection, intake decisions, git source handling, stale reviews, and a full review lifecycle against simulated GitHub data.

For the first release, publish this repository as `HermannBjorgvin/swamped`, keep the release candidate’s commit SHA for the caller pin, and run the preview and one publish/reply cycle in a test repository. Verify a fork PR, the quiet timer and the no-permissions relay. Then tag that tested commit and publish the release. If listing the action in Marketplace, choose the Marketplace option when drafting the release and confirm the listing name and agreement in GitHub. Use the tested commit SHA for consumer rollouts. Revert the consumer switch commit to roll back.

GitHub documents [reusable workflows and composite actions](https://docs.github.com/en/actions/concepts/workflows-and-actions/reusing-workflow-configurations), [same-repository action references](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax), and [Marketplace publication](https://docs.github.com/en/actions/how-tos/create-and-publish-actions/publish-in-github-marketplace).
