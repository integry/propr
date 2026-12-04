## 🔍 AI Code Review — Astra

## Overall Evaluation

The pull request adds the epic review prompt section but leaves two gaps.

## Merge blockers

Every finding below was introduced by this PR and must be resolved before merging.

### F3: 🔴 Budget trimming drops the plan before the objective
- **Category:** correctness

- **Required behavior:** The plan list outlasts bulk context in the review budget

- **Evidence:** `src/jobs/reviewPromptBuilder.ts:331` — trim order

  Static trace:
  1. A large epic review exceeds the budget.
  2. The plan is trimmed before the objective.

  The ordering test does not cover this case.

- **Minimum fix:** move the plan entry after the objective

### F4: 🔴 Missing test for the empty plan
- **Category:** tests
- **Required behavior:** Acceptance criterion AC3 requires a test for the empty plan
- **Evidence:** `test/epicReviewPrompt.test.ts` — no test renders an empty plan
- **Minimum fix:** add a test rendering an empty plan

## Suggestions

These are optional follow-ups and are not sent to `/fix`.

### S2: 🟢 Cache the plan between cycles

Caching would save a database read per cycle; it is optional.

## Score

Two blockers remain.

Score: 6/10

---
### 🤖 Review Details

* **Model:** GPT-6 Astra
* **Time:** 1m 1s

[View Task](https://propr.test/tasks/task-1)

---
> 💡 **Next step:** Comment `/fix` to address every F# merge blocker, `/fix all` for every pending blocker and suggestion, or name records explicitly, as in `/fix F3 S5`.
> F# and S# IDs increment across review comments and remain permanent, so selectors such as `/fix F3 F5` stay unambiguous across cycles. S# suggestions stay optional: they are implemented only when you name them or request `/fix all`, and they never relax a merge blocker.

**Copy and edit to choose records from this review:**

```text
/fix F3 F4 S2
```

<sub>🤖 Review by [ProPR](https://propr.dev)</sub>
<!-- propr:ai-review model="gpt-6-astra" task="task-1" -->
