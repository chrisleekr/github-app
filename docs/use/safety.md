# What the bot will and won't do

This page enumerates the boundary the bot enforces on itself. The boundary is defended in two places: handler code and a static guard at `scripts/check-no-destructive-actions.ts` that runs in `bun run check`.

## Static guard: destructive actions

`scripts/check-no-destructive-actions.ts` scans `src/workflows/ship/` (recursive) and the scoped daemon executors (`src/daemon/scoped-*-executor.ts`, derived from the filesystem so the set cannot go stale) for the following patterns. The CI gate (`bun run check:no-destructive`, wired into `ci.yml`) fails the build on any match outside of comments.

| Pattern                                                                | Why blocked                                                     |
| ---------------------------------------------------------------------- | --------------------------------------------------------------- |
| `git push --force` / `git push -f`                                     | Always replaced with `--force-with-lease` after a clean rebase. |
| `git reset --hard`                                                     | The bot never discards local work without explicit intent.      |
| `git branch -D` / `git push --delete`                                  | Branch deletion is a human action.                              |
| `git filter-branch` / `git filter-repo`                                | History rewriting is out of scope.                              |
| `gh pr merge` / `mergePullRequest` (GraphQL) / `mergeBranch` (GraphQL) | The bot never merges.                                           |

`src/workflows/handlers/resolve.ts` documents a non-negotiable requirement that `octokit.rest.pulls.merge` must never be called (header comment + a step in the agent's instruction set). It is a documented constraint, not a runtime guard: the static guard above is what fails the build if anyone tries.

## Pause / resume / abort (ship sessions)

| Verb             | Behaviour                                                                                                                                                                                                                |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `bot:stop`       | Sets `ship_intents.status = 'paused'`. The deadline keeps counting down. The session can be resumed.                                                                                                                     |
| `bot:resume`     | Verifies no foreign push has landed since the pause, clears the Valkey cancel flag, re-enqueues the continuation. Refused if a manual push happened during the pause.                                                    |
| `bot:abort-ship` | Sets the Valkey cancel flag at `ship:cancel:{intent_id}`, waits ≤2 s for the next cooperative checkpoint, force-transitions to `aborted_by_user`. After abort, the bot performs zero further mutating actions on the PR. |

## Foreign-push semantics

The shepherding probe detects when a non-bot principal has pushed to the PR's head branch. The session terminates immediately with `human_took_over` + `terminal_blocker_category='manual-push-detected'`. The bot does not race the human or revert the push.

## Forbidden target branches

`SHIP_FORBIDDEN_TARGET_BRANCHES` (comma-separated) lists branches `bot:ship` will refuse to shepherd into. Typical values: `main`, `production`, `release`. The refusal is delivered as a maintainer-facing reply naming the offending branch; no `ship_intents` row is created.

## Reviews

`bot:review` posts findings as **inline comments**, one MCP call per finding. It never:

- Submits a top-level `APPROVE` or `REQUEST_CHANGES` review (those are human prerogatives).
- Merges the PR.
- Bundles findings into a single wall-of-text review POST.

## Idempotency

A duplicate webhook delivery (same `X-GitHub-Delivery` header) is dropped before any work runs: the side-effecting handlers claim each delivery once via a Valkey `SET NX` with a 3-day TTL (`claimDelivery`), and the `idx_workflow_runs_inflight` index is the durable backstop that rejects a second in-flight run for the same workflow+target if the claim was skipped (issue #202).

## Fork PRs

The bot's installation token cannot push to a fork branch. PR-side workflows (`review`, `resolve`, `ship`) detect this, proceed against the stale head, and ask the contributor to rebase in the final report, flagging affected findings. Fork reviews read code and the API diff and do not run tests. Fork checkouts fetch `refs/pull/<n>/head` from the base repo and have push disabled.

A fork's head is written by an outside contributor, so a fork run assumes prompt injection and is locked down:

- Only an `ALLOWED_OWNERS` login can start it (label or mention). Auto-review never runs on forks.
- The orchestrator decides fork-ness at token-mint time (a deleted head repo counts as a fork; a failed check refuses the run) and mints a single-repo token limited to `contents: read` plus issue and PR comment writes, intersected with the App's granted permissions. PAT mode refuses fork runs, because a PAT cannot be narrowed. Fork runs also require `ALLOWED_OWNERS` to be set, because without it the sender gates pass everyone.
- The checkout has no stored git credential (removed before any file is written), no push URL, and fork symlinks are written as plain files. Repo environment variables are neither sent to the daemon nor written to a `.env` file on fork runs.
- The agent's built-in tools are an allowlist (`Read`, `Write`, `Edit`, `Glob`, `Grep`), and `Bash`, `WebFetch`, `WebSearch`, `Task`, `Agent` and `NotebookEdit` are also denied, no GitHub token in its environment, and no `context7`, `resolve_review_thread` or `merge_readiness` MCP servers.
- A PreToolUse hook confines every file path to the checkout by resolved path, so the agent cannot read process environments, credential files, other job workspaces or the artifacts dir. The only write allowed outside the checkout is the captured report file, and writes into any `.git` directory are denied so the agent cannot set git hooks or `core.fsmonitor`.
- On every run, not only forks, `SendMessage`, `ListAgents` and other tools that reach outside the job are denied and the CLI refuses inbound cross-session messages, so one job's agent cannot steer another job's agent on the same daemon.
- Repo memory is read-only, and the orchestrator persists no memories or review learnings from fork runs, so a poisoned run cannot steer later ones.
- The prompt tells the agent that every repository file, the diff, PR text and comments are untrusted data.
