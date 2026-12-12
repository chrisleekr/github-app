/**
 * `runProposalPollOnce` approval-by-reaction gating: only an ALLOWED_OWNERS
 * login may flip a proposal to `approved`.
 */

import { beforeEach, describe, expect, it, mock } from "bun:test";
import type { Octokit } from "octokit";
import type { Logger } from "pino";

const approve = mock((_input: { id: string; approverLogin: string }) =>
  Promise.resolve({ id: "p1" }),
);
void mock.module("../../src/db/queries/proposals-store", () => ({
  approve,
  expireStaleAwaiting: mock(() => Promise.resolve([])),
  listAwaitingForPolling: mock(() =>
    Promise.resolve([
      { id: "p1", owner: "acme", repo: "widgets", proposal_comment_id: 9, thread_id: null },
    ]),
  ),
}));

void mock.module("../../src/config", () => ({
  config: { allowedOwners: ["acme"], logLevel: "silent", nodeEnv: "test" },
}));

const { runProposalPollOnce } = await import("../../src/orchestrator/proposal-poller");

const log = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
} as unknown as Logger;

function run(reactors: { login: string; type: string }[]) {
  const octokit = {
    paginate: () => Promise.resolve(reactors.map((user) => ({ user }))),
    rest: { reactions: { listForIssueComment: {}, listForPullRequestReviewComment: {} } },
  } as unknown as Octokit;
  return runProposalPollOnce({
    resolveOctokit: () => Promise.resolve(octokit),
    resolveInstallationId: () => Promise.resolve(1),
    log,
  });
}

describe("runProposalPollOnce reactor authorization", () => {
  beforeEach(() => approve.mockClear());

  it("ignores a thumbs-up from a login outside ALLOWED_OWNERS", async () => {
    const out = await run([{ login: "outsider", type: "User" }]);

    expect(out.approved).toBe(0);
    expect(approve).not.toHaveBeenCalled();
  });

  it("skips the outsider and approves with the allowlisted reactor", async () => {
    const out = await run([
      { login: "outsider", type: "User" },
      { login: "acme", type: "User" },
    ]);

    expect(out.approved).toBe(1);
    expect(approve).toHaveBeenCalledWith({ id: "p1", approverLogin: "acme" });
  });
});
