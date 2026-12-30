# Swamped

![Swamped? GitHub review workflow for solo maintainers. Runs on your Claude subscription.](assets/banner.svg)

Swamped is the workflow I created for my open source project once I was swamped with the number of pull requests I was getting.

It solved for me the problem of accepting and reviewing pull requests, nit picking the pull requests descriptions, asking authors to split pull requests, and being discerning about not reviewing slop grenades.

I guess it's similar to Code Rabbit but uses my Claude setup token and built with solo open source maintainers in mind in the age of AI pacing where if you can't keep up you'll feel like you're drowning.

Feel free to use it or not or create a pull requests or fork it, not really thinking about it for others but wanted to allow anyone to use it if they felt it was useful in their case.

[Install Swamped](SETUP.md) with `swamped init`. New contributions get lightweight triage by default. **Possibly related** links appear in the PR status or in one issue comment when there’s a useful match.

## When a PR lands

```mermaid
flowchart TD
    PR["Pull request"] --> Intake["🐬 Read the description and diff"]
    Intake --> Feature{"Does this feature need a maintainer decision?"}
    Feature -->|Yes| Ask["Ask the maintainer if they want it"]
    Ask -->|Defer| Hold["Hold for a revised scope or decision"]
    Ask -->|Approve or request review| Scope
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
    Fix --> Reply["Reply on the PR when ready"]
    Evidence --> Reply
    Choice --> Reply
    Reply --> Review
    Ready --> Merge["Maintainer checks CI and decides whether to merge"]
```

[Set up Swamped on GitHub](SETUP.md) · [Architecture](ARCHITECTURE.md) · [MIT license](LICENSE)
