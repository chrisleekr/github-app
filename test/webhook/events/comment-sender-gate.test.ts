/**
 * Mentions must come from an ALLOWED_OWNERS login, not just land on an allowlisted repo.
 * Otherwise anyone who can comment on a public repo starts runs on the deployment's
 * credentials, including against fork PR code they control.
 */

import type { IssueCommentEvent, PullRequestReviewCommentEvent } from "@octokit/webhooks-types";
import { beforeEach, describe, expect, it, mock } from "bun:test";
import type { Octokit } from "octokit";

const testLog = {
  info: mock(() => {}),
  warn: mock(() => {}),
  error: mock(() => {}),
  debug: mock(() => {}),
  child: mock(function (this: unknown) {
    return this;
  }),
};
void mock.module("../../../src/logger", () => ({
  logger: testLog,
  createChildLogger: mock(() => testLog),
}));

const mockDispatchCommentSurface = mock((_input: unknown) => Promise.resolve(false));
void mock.module("../../../src/workflows/ship/command-dispatch", () => ({
  dispatchCanonicalCommand: mock(() => undefined),
  dispatchCommentSurface: mockDispatchCommentSurface,
}));
void mock.module("../../../src/workflows/dispatcher", () => ({
  dispatchByLabel: mock(() => Promise.resolve({ status: "ignored", reason: "test" })),
  dispatchWorkflowByName: mock(() => Promise.resolve({ status: "ignored", reason: "test" })),
}));
void mock.module("../../../src/core/trigger", () => ({ containsTrigger: (): boolean => true }));
void mock.module("../../../src/webhook/idempotency", () => ({
  claimDelivery: (): Promise<boolean> => Promise.resolve(true),
}));
void mock.module("../../../src/db/queries/conversation-store", () => ({
  deleteTarget: mock(() => Promise.resolve()),
  softDeleteComment: mock(() => Promise.resolve()),
  upsertComment: mock(() => Promise.resolve()),
  upsertTarget: mock(() => Promise.resolve()),
}));
void mock.module("../../../src/orchestrator/proposal-poller", () => ({
  runProposalPollOnce: mock(() => Promise.resolve()),
}));
void mock.module("../../../src/utils/reactions", () => ({
  addReaction: mock(() => Promise.resolve()),
}));
void mock.module("../../../src/workflows/ship/reactor-bridge", () => ({
  fireReactor: mock(() => undefined),
}));
void mock.module("../../../src/config", () => ({
  config: { allowedOwners: ["acme"], logLevel: "silent", nodeEnv: "test" },
}));

const { handleIssueComment } = await import("../../../src/webhook/events/issue-comment");
const { handleReviewComment } = await import("../../../src/webhook/events/review-comment");

const octokit = {} as unknown as Octokit;

function issueComment(commenter: string): IssueCommentEvent {
  return {
    action: "created",
    installation: { id: 1 },
    comment: { id: 1, body: "@chrisleekr-bot review", user: { login: commenter, type: "User" } },
    issue: { number: 7, title: "t", pull_request: {} },
    repository: { name: "repo", owner: { login: "acme" } },
  } as unknown as IssueCommentEvent;
}

function reviewComment(commenter: string): PullRequestReviewCommentEvent {
  return {
    action: "created",
    installation: { id: 1 },
    comment: { id: 2, body: "@chrisleekr-bot review", user: { login: commenter, type: "User" } },
    pull_request: { number: 7, title: "t", draft: false, base: { ref: "main" } },
    repository: { name: "repo", owner: { login: "acme" } },
  } as unknown as PullRequestReviewCommentEvent;
}

async function flushDispatch(): Promise<void> {
  for (let i = 0; i < 10; i++) {
    // eslint-disable-next-line no-await-in-loop
    await Promise.resolve();
  }
  await new Promise((resolve) => setTimeout(resolve, 0));
}

const surfaces = [
  {
    name: "issue/PR comment",
    fire: (who: string): void => {
      handleIssueComment(octokit, issueComment(who), `d-issue-${who}`);
    },
  },
  {
    name: "review comment",
    fire: (who: string): void => {
      handleReviewComment(octokit, reviewComment(who), `d-review-${who}`);
    },
  },
];

describe("mention commenter gate", () => {
  beforeEach(() => {
    mockDispatchCommentSurface.mockClear();
  });

  for (const surface of surfaces) {
    it(`${surface.name} from an outsider on an allowlisted repo is dropped`, async () => {
      surface.fire("outsider");
      await flushDispatch();
      expect(mockDispatchCommentSurface).not.toHaveBeenCalled();
    });

    it(`${surface.name} from an allowlisted login dispatches (case-insensitive)`, async () => {
      surface.fire("ACME");
      await flushDispatch();
      expect(mockDispatchCommentSurface).toHaveBeenCalledTimes(1);
    });
  }
});
