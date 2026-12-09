# Swamped

![Swamped — pull request triage for solo maintainers](assets/banner.svg)

I built Swamped for [Clawdmeter](https://github.com/HermannBjorgvin/Clawdmeter) when pull requests started landing faster than I could review them. With AI, someone can send a week’s worth of changes in an afternoon. I was spending my evenings figuring out what a PR actually did, whether I wanted it, and how to ask the author to split it.

Swamped runs on GitHub Actions using my Claude Code setup token. It reads the description against the diff and brings me the questions that need a maintainer. Sometimes a messy description hides a good fix. Sometimes it’s a slop grenade. I want to make that call before spending a full review on it.

## When a PR lands

```mermaid
flowchart TD
    PR["Pull request"] --> Intake["🐬 Read the description and diff"]
    Intake --> Feature{"New feature from a contributor?"}
    Feature -->|Yes| Ask["Ask the maintainer if they want it"]
    Ask -->|Defer| Hold["Hold for a revised scope or decision"]
    Ask -->|Approve| Scope
    Feature -->|No| Scope{"Would a split help?"}
    Scope -->|Yes| Author["Ask the author why the changes belong together"]
    Author -->|Keep together| Review["Review the code"]
    Author -->|Split| Revise["Wait for the revised PR"]
    Scope -->|No| Review
```

## When the review comes back

```mermaid
flowchart TD
    Review["🐬 Check the code and earlier feedback"] --> Fix["Concrete defect → request changes"]
    Review --> Evidence["Missing evidence → ask the author"]
    Review --> Choice["Product decision → ask the maintainer"]
    Review --> Ready["Looks good → recommend merging"]
    Fix & Evidence & Choice --> Reply["Reply on the PR when ready"]
    Reply --> Review
    Ready --> Merge["Maintainer checks CI and decides whether to merge"]
```

I made this for my own queue. If it helps with yours, [set it up on a project](SETUP.md), fork it, or send a PR. You’ll need your own Claude Code setup token.
