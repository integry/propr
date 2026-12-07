---
sidebar_position: 8
sidebar_label: "ProPR Review Status"
title: "Show ProPR's review result as a check on the pull request"
description: "ProPR publishes each review result as a ProPR review check run or commit status on the reviewed commit, so GitHub's merge box, branch protection and rulesets can see it."
---

# ProPR Review Status

After every review, ProPR publishes the result on the reviewed commit as one status named **`ProPR review`**. It appears in the pull request's checks list and merge box next to your CI, and GitHub features that read checks (branch protection, rulesets, other tools) can use it.

It is **information only**. ProPR's own decisions never depend on it: auto-merge does not read it, Ultrafix does not wait for it, and a failing `ProPR review` never posts a "CI failed" follow-up or starts a fix. ProPR leaves it out of everything it treats as CI, by its name and by the App that created it.

## What it says

| Situation | Status |
|---|---|
| The review reached the goal and was complete | ✅ success |
| The score is below the goal, there are merge blockers, or a reviewer failed | ❌ failure |
| The review was partial (part of the diff, or an epic whose plan is not finished) | ❌ failure, even at or above the goal; the summary says the review was partial |
| An Ultrafix loop is still running | ⏳ in progress (pending as a commit status) |
| An Ultrafix loop ended | the final review's result on the last reviewed commit; a loop that ended without reaching its goal is never a success |

The goal is the Ultrafix goal of the loop when the review is part of one, otherwise the instance review goal (**Settings → Ultrafix & escalation → Ultrafix → Rating goal**). With several reviewers, the weakest review decides. The summary lists the score, the goal and the number of merge blockers, and links to the review comment.

The status belongs to the commit that was reviewed. A new commit has no `ProPR review` status until it is reviewed.

## Permission

ProPR authenticates as its GitHub App installation and publishes:

1. a **check run**, when the App has **Checks: Read and write**;
2. otherwise a **commit status** with the same name, when the App has **Commit statuses: Read and write**;
3. otherwise nothing. ProPR logs this once per repository and carries on; a review never fails because the status could not be published.

New Apps created with `propr github-app create` request **Checks: Read and write**. For an existing App, open the App's settings on GitHub → **Permissions & events → Repository permissions**, set **Checks** to **Read and write**, save, and approve the updated permissions on the installation. `propr check --verify` warns while Checks write access is missing. A commit that already has a `ProPR review` commit status from before the change keeps it, but ProPR updates it to the same result each time it publishes a check run there, so an earlier failing or pending status does not linger. See [GitHub App authentication](../operations/github-auth.md#permissions-and-events).

## Turning it off

**Settings → Workflow & PR rules → Repository defaults → Publish the ProPR review status** (on by default). The same setting is `review_status_check_enabled` in the MCP `update_execution_settings` tool and in `propr setting update review_status_check_enabled false`. With it off, ProPR publishes nothing; statuses already published stay on their commits.

## Making it a required check

You can require a passing ProPR review before a pull request can merge, where your repository's plan supports required status checks. On GitHub Free, required checks are available for public repositories; private repositories need GitHub Pro, Team or Enterprise. On a free account with a private repository the status is still shown on the pull request, and nothing else changes.

1. Let ProPR review a pull request once, so GitHub knows the `ProPR review` check.
2. Open the repository's **Settings → Rules → Rulesets** (or **Settings → Branches → Branch protection rules**) for the base branch.
3. Enable **Require status checks to pass** and add **`ProPR review`**. When ProPR publishes a check run, select the ProPR GitHub App as its source.

Keep in mind:

- A required `ProPR review` blocks merging while an Ultrafix loop is in progress and on every new commit until it is reviewed.
- ProPR's auto-merge itself never reads the status. It still follows the [auto-merge policy](./repository-workflow.md) and CI; with the check required, GitHub refuses a merge whose `ProPR review` is not passing, ProPR's included.
