# Installing Swamped on GitHub.com

## CLI

From the root of a public GitHub.com repository, use Node 22 or newer, Git and an authenticated GitHub CLI with admin access. Until the npm package and first GitHub release are published, run the installer from a trusted Swamped checkout. Use its full commit SHA.

```sh
installer=/path/to/swamped
sha=$(git -C "$installer" rev-parse HEAD)
node "$installer/cli/install.mjs" init --sha "$sha" --dry-run
node "$installer/cli/install.mjs" init --sha "$sha"
```

After publication, the equivalent commands use the latest release and pin its full SHA.

```sh
npx @hermannbjorgvin/swamped init
npx @hermannbjorgvin/swamped doctor
npx @hermannbjorgvin/swamped update
```

Review the plan before accepting. Run `claude setup-token` separately and paste the token only into the GitHub CLI prompt if the secret is missing. The installer creates missing settings and writes two workflow files locally. Automatic reviews and repository-wide bot approvals are separate choices, both off by default on a fresh installation. It never commits or pushes. After merging the files, run `doctor` to check the default branch and settings. Use `update --dry-run` to preview a pin change.

## Triage

Triage is on by default, independent of automatic review. Set the repository Actions variable `SWAMPED_TRIAGE=false` or pass `triage: false` to disable it. Owners, the designated maintainer and bots are skipped. The workflow checks the latest 100 openings and skips triage if more than 20 outside contributions opened in the last 24 hours.

Swamped suggests up to three existing topical labels and up to five **Possibly related** links from issue and PR titles, including closed items. Open Discussions are included when available. PR links stay in Review status. An issue gets one comment only when there are links. Drafts, on-demand PRs and issues use a small Sonnet call. Automatic PR reviews reuse intake.

### Upgrading an existing caller

Compare your caller with [the example](examples/pr-review-assistant.yml). Add the `issues` opened event, `issues: write`, `discussions: read` and the `triage` input. Keep your existing review settings and CI workflow names. Allow `issues` in the caller's event policy before switching pins. Check shared policies manually. Retire standalone triage in the same change to avoid duplicate comments. To roll back, revert the caller and restore the standalone workflow together.

## Feature scope

By default Swamped asks before reviewing a contributor's new product feature. Set `auto_scope: true` in the caller or `SWAMPED_AUTO_SCOPE=true` in the example caller to ask only when a change clearly conflicts with the project's purpose. In-scope features proceed quietly. Split questions and code review still apply.

Automatic scope uses the PR description, diff, existing code and up to three issues linked from the same repository. Swamped includes issue excerpts and recent verified maintainer comments as context. A linked issue cannot authorize a PR. Missing issues are skipped.

With a feature question open, the maintainer can say “Start review” on the PR or quote that question and request review. This permits code review without accepting the feature, cancelling a deferral or waiving a split. A contributor's review request cannot clear the feature question.

## Author lists

The [example caller](examples/pr-review-assistant.yml) reads two optional repository Actions variables. Both default to empty. Use comma-separated GitHub logins such as `alex, sam`. Matching ignores case and accepts a leading `@`.

| Variable | Workflow input | Effect |
| --- | --- | --- |
| `SWAMPED_AUTO_REVIEW_AUTHORS` | `auto_review_authors` | Start intake automatically and follow the author's PRs even with all-PR review off. |
| `SWAMPED_SKIP_FEATURE_APPROVAL_FOR` | `skip_feature_approval_for` | Skip the maintainer's feature question once intake starts. This alone never starts a review. |

Use both lists for contributors whose features can go straight to split assessment and code review. Existing maintainer deferrals, exclusions, date cutoffs and checks still apply. Only the PR author's GitHub login counts. An author cannot approve features on someone else's PR. Changes take effect on the next eligible event. A manual run can pick up changes immediately.

## Manual setup

1. Copy both files from [examples](examples) into your repository's `.github/workflows/`. Keep the relay filename and workflow name as supplied. Replace `RELEASE_SHA` in the assistant workflow with the full published release commit.
2. Add a repository Actions secret named `CLAUDE_CODE_OAUTH_TOKEN` with your Claude Code setup token. Model calls consume that account's usage. For an organization repository, set the repository variable `SWAMPED_MAINTAINER` to the GitHub login of the person who makes feature decisions. Personal repositories default to the owner.
3. Create the repository environment `pr-review-quiet` with a **5 minute wait timer** and no reviewer or custom protection gates. Permit the caller workflow to run its GitHub-hosted jobs and grant the token permissions declared in the example.
4. For a public repository, configure an active **Actions event policy** for `.github/workflows/pr-review-assistant.yml` allowing `issues`, `pull_request_target`, `issue_comment`, `workflow_run` and `workflow_dispatch`. GitHub's default public-repository policy can block `pull_request_target` before any job starts. Opening a PR and pushing to its branch use that event; a successful manual preview does not test this policy. See [the scoped CLI example below](#allow-the-caller-events).
5. To let Swamped submit formal **Approve** reviews, open **Settings → Actions → General → Workflow permissions** and enable **Allow GitHub Actions to create and approve pull requests**. Keep the default token permissions read-only; Swamped declares its job permissions. With approvals disabled, Swamped still reviews and mentions the maintainer, but posts its merge recommendation as a comment review. This setting does not enable automatic merging.
6. On the default branch, open **Actions → PR review assistant → Run workflow**. Pick a PR number and **preview**. Inspect the job logs. Choose **publish** on a test PR to check the resulting comments.
7. Choose how to start intake:

   - **On demand (default).** Post “Please review this PR” as a standalone maintainer comment. Swamped runs intake and follows replies, pushes, and configured CI events on that PR. The request comment is the opt-in record. To stop following a PR in this mode, delete or edit away its review requests. A manual Actions preview or publish alone is one run.
   - **Selected PRs.** Set `SWAMPED_AUTO_REVIEW_PRS` to a comma-separated list of PR numbers to handle their pushes and conversations automatically.
   - **All eligible PRs.** Set `SWAMPED_AUTO_REVIEW_ALL_PRS=true`. Existing open PRs enter on their next event or a manual request.

CI stays in GitHub’s checks panel, including runs awaiting maintainer approval; Swamped does not copy a CI snapshot into Review status. CI does not affect the code verdict. To let CI completion refresh review state, add the workflow’s display name to the caller’s `workflow_run.workflows` list. The caller needs `checks: read`, `statuses: read` and `actions: read`.

To leave an existing backlog alone, set `SWAMPED_EXCLUDE_PRS_OPENED_BEFORE` in the example caller, or pass `exclude_prs_opened_before: '2027-01-01'` directly. A PR opened on January 1 (UTC) qualifies. A PR opened on December 31 stays excluded after a push or reopen. A blank date leaves all opening dates eligible.

The review status comment includes a small banner linking to Swamped by default. Set `show_banner: false` under the caller's `with:` to hide the footer. The next published status refresh updates the existing comment in place.

Both the date cutoff and `excluded_prs` (a list of PR numbers) apply to automatic events, comment requests, and manual preview or publish. The optional `resolve_legacy_claude_threads` input allows resolving verified older Claude bot threads. See the [callable workflow](.github/workflows/intake.yml) for the complete interface.

The [root action](action.yml) performs analysis and emits `active`. Its inputs are `pr`, `claude_token` and optionally `trigger`. On an active run it writes `.swamped/.review/handoff.json` for the publisher. The [installation example](examples/pr-review-assistant.yml) calls the reusable workflow so permissions, concurrency, quiet period, and publication work together. For direct action use, supply a clean trusted default-branch workspace on Ubuntu, a read-only job token, and the same timeout as the analysis job. The source fetch supports public GitHub.com repos.

## Allow the caller events

For a repository without an applicable event policy, run this once with an administrator's GitHub CLI login. If a policy already applies, update it instead; organization or enterprise restrictions may require an administrator at that level.

```sh
swamped_repo=OWNER/REPO
gh api --method POST "repos/$swamped_repo/actions/policies" --input - <<'JSON'
{
  "name": "Swamped PR review events",
  "enforcement": "active",
  "conditions": {
    "workflow_path": {
      "include": [".github/workflows/pr-review-assistant.yml"],
      "exclude": []
    }
  },
  "rules": [{
    "type": "restrict_action_events",
    "parameters": {
      "allowed_events": ["issues", "pull_request_target", "issue_comment", "workflow_run", "workflow_dispatch"]
    }
  }]
}
JSON
```

Use your caller's actual filename if you renamed it. This policy targets only that workflow, leaving other workflows' event policies alone. Swamped runs trusted workflow code and reads contributor source without executing it; keep that boundary when customizing the caller. See [GitHub's event-policy guidance](https://docs.github.com/en/actions/reference/security/securely-using-pull_request_target#default-policy-for-pull_request_target) and [policy API](https://docs.github.com/en/rest/actions/policies#create-a-repository-actions-policy).

## Verify the installation

Use an eligible test PR: enable all-PR intake in a test repository, or select a PR and reopen it. Allow the five-minute quiet period after each event.

| Event | What to verify |
| --- | --- |
| Open or reopen the PR | The `pull_request_target` run reaches jobs instead of failing at startup, and intake produces a question or a code review. |
| Push an update | A `synchronize` event starts the workflow and the summary reflects the new revision. A push alone need not repeat code review; pending discussion is still handled. |
| Reply with a courtesy such as “Thanks” | The reply is recorded without another code review or duplicate summary. |
| Ask “Please review this PR again” | A fresh review runs through intake and updates the existing summary. |

When code review recommends merging and bot approvals are enabled, verify an **Approved** review in the PR timeline. A comment recommendation alone does not verify that permission. Approval does not merge the PR or replace the maintainer's CI check.

CI-completion events can replace an earlier run during the quiet period. A cancelled quiet-period run is expected when a newer run for the same PR takes over; check that the surviving run finishes. A manual preview cannot verify publication, automatic event policy, or reply handling.

## Development and first release

Use Node 24. Run `npm test` in the repository root for the installer. From `engine/`, run `npm ci --ignore-scripts`, `npm run typecheck` and `npm test`. Tests exercise selection, SDK tool permissions and sanitized errors, Git source handling, and the actual LangGraph lifecycle against simulated GitHub data. See [the architecture](ARCHITECTURE.md) for graph nodes, model choices, recovery and candidate previews.

For the first release, publish this repository as `HermannBjorgvin/swamped`, keep the release candidate’s commit SHA for the caller pin, and run the preview and one publish/reply cycle in a test repository. Verify a fork PR, the quiet timer and the no-permissions relay. Then tag that tested commit and publish the release. If listing the action in Marketplace, choose the Marketplace option when drafting the release and confirm the listing name and agreement in GitHub. Use the tested commit SHA for consumer rollouts. Revert the consumer switch commit to roll back.

GitHub documents [reusable workflows and composite actions](https://docs.github.com/en/actions/concepts/workflows-and-actions/reusing-workflow-configurations), [same-repository action references](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax), and [Marketplace publication](https://docs.github.com/en/actions/how-tos/create-and-publish-actions/publish-in-github-marketplace).
