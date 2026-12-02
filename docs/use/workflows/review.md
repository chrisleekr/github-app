# `bot:review`

Reads a PR diff in full, cross-references with the rest of the codebase, and posts findings as inline comments.

| Field           | Value                                                                                                                                                    |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Label           | `bot:review`                                                                                                                                             |
| Mention         | `@chrisleekr-bot review this PR` · `@chrisleekr-bot do a code review` · `@chrisleekr-bot check for issues`                                               |
| Auto-trigger    | A push to an open PR by an `AUTO_REVIEW_USERS` login, when the repo sets `workflows.review.auto: true`. See [Auto review](../repo-config.md#auto-review) |
| Accepted target | Pull request                                                                                                                                             |
| Requires prior  | _none_                                                                                                                                                   |
| Artifact        | `$BOT_ARTIFACT_DIR/REVIEW.md` (sibling temp dir, never committed to the repo)                                                                            |
| Side effects    | Inline review comments via `mcp__github_inline_comment__create_inline_comment`                                                                           |
| Source          | `src/workflows/handlers/review.ts`                                                                                                                       |

## Duplicate findings

Each finding is posted as its own review thread, and re-running the workflow does
not repost a finding that is still open: a new comment is skipped when this bot
already has a live comment on the same file, line, and diff side.

Matching is by location, not wording, because the agent rewords the same finding
between runs. Two consequences worth knowing:

- What happens once the code around a finding moves is deliberately not relied
  on. The REST reference documents no nulling rule for a review comment's `line`,
  so the finding is either re-reported on its new line or stays suppressed while
  that thread lives. Settling it means switching the check to GraphQL
  `PullRequestReviewThread.isOutdated`.
- A genuinely _different_ second finding on an already-commented line is
  suppressed. The prompt already asks for one comment per finding on the most
  relevant line, so this is rare.

This matters most under [auto review](../repo-config.md#auto-review), where the
workflow can run on every push.

## Method

The agent operates as a senior engineer:

- Reads every changed file in full, not just the diff window.
- Cross-references callers, tests, and related code.
- Runs `bun test`, `bun run typecheck`, `bun run lint` when uncertain.
- Only posts findings it can defend with evidence.

Each finding is posted as an inline comment in a three-block layout (status line, bold one-line title, prose reasoning, then a `**Suggested fix:**` line). The same shape is used by `resolve`, `bot:fix-thread`, and `bot:chat-thread` (which replaced `bot:explain-thread` as the conversational executor for review threads) so all bot output reads consistently.

| Severity | Inline-comment status line             | REVIEW.md tag | Meaning                                            |
| -------- | -------------------------------------- | ------------- | -------------------------------------------------- |
| Blocker  | `_⚠️ Potential issue_ \| _🔴 Blocker_` | `[blocker]`   | Must fix before merge, correctness or security.    |
| Major    | `_⚠️ Potential issue_ \| _🟠 Major_`   | `[major]`     | Should fix before merge, likely bug, missing test. |
| Minor    | `_💭 Suggestion_      \| _🟡 Minor_`   | `[minor]`     | Nice to fix, readability.                          |
| Nit      | `_💭 Suggestion_      \| _🔵 Nit_`     | `[nit]`       | Taste, optional. Not counted in `findings.total`.  |

The bracketed REVIEW.md tags drive the `countFindings` parser (see `src/workflows/handlers/review.ts`); the inline status-line emojis drive presentation. Both are required.

Findings are posted **one MCP call per finding**, never as a single bundled review. This guarantees each finding lands on the right line with its own resolvable thread.

## No-findings case

The agent must still post a top-level review body listing exactly what was checked (files read, classes of issue scanned, tests run) and why no issues were flagged. Silence is indistinguishable from "didn't actually look".

## Branch refresh

If the PR head is behind base **and** the branch is not on a fork, the agent rebases onto base, resolves conflicts honestly (reads the surrounding code, runs typecheck and tests, never blindly takes ours/theirs), and force-pushes with `--force-with-lease`. Fork PRs are reviewed against the stale head with affected findings flagged, and the final report asks the contributor to rebase. Fork reviews read code and the API diff and do not run tests.

## Outputs

| Field                                                       | Type                                                    | Notes                                                       |
| ----------------------------------------------------------- | ------------------------------------------------------- | ----------------------------------------------------------- |
| `state.head_sha`                                            | string                                                  | The SHA the review ran against (post-rebase if applicable). |
| `state.changed_files`, `state.additions`, `state.deletions` | numbers                                                 | Diff stats.                                                 |
| `state.branch_state`                                        | `{commits_behind_base, commits_ahead_of_base, is_fork}` | Pre-refresh snapshot.                                       |
| `state.findings`                                            | `{blocker, major, minor, nit, total}`                   | Counted from the severity tags; `total` excludes `nit`.     |
| `state.report`                                              | markdown                                                | Full `REVIEW.md`.                                           |
| `state.costUsd`, `state.turns`                              | metrics                                                 | _none_                                                      |

## Push policy

The only push acceptable from `review` is `git push --force-with-lease` after a clean rebase onto base (same diff, fresh head SHA). The handler never creates code commits, never calls `pulls.merge`, never posts an `APPROVE` or `REQUEST_CHANGES` review.

## Failure handling

Every failure path (`runPipeline` failure, the outer handler catch, or any sync/async throw before the pipeline runs) returns `status: "failed"` with two distinct outputs:

- **Public tracking comment**: a safe constant: `"review pipeline execution failed, see server logs for details."` Never carries the raw error string, since octokit error stacks include the request URL with the installation token (`https://x-access-token:GHS_xxx@…`).
- **Operator surfaces (DB + logs)**: `state.failedReason` on the `workflow_runs` row plus runner and controller `pino` lines. The controller applies the credential-output boundary before persisting the runner's SDK reason.

## Review learnings

`review` is one of two workflows (with `resolve`) that loads persisted review-policy directives from the `review_learnings` table and renders them into the prompt. Loaded directives whose `file_glob` matches at least one changed file are surfaced verbatim in a `<review_learnings_…>` block ahead of the diff, and their IDs flow back through `appliedReviewLearningIds` on the handler result so the orchestrator can bump `use_count` precisely. The tracking comment ends with a `🧠 Learnings used` collapsible footer when at least one directive applied. See `docs/use/review-learnings.md` for the full feature, gating (`REVIEW_LEARNINGS_ENABLED`, per-repo `.github-app.yaml` opt-out), and operator notes.

## Per-repo review policy

A repo's `.github-app.yaml` can shape this workflow through two `workflows.review` keys: `instructions` (owner-trusted review policy injected into the prompt, overriding the agent's default heuristics) and `path_filters` (changed files matching a glob are dropped from the prompt the reviewer sees). Both are resolved during controller-owned runner payload preparation, and `path_filters` is advisory prose only, not an access boundary. See [Per-repo configuration](../repo-config.md) for the schema, ceilings, and trust model.
