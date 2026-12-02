import { describe, expect, it, mock } from "bun:test";

import {
  forkCheckViaApp,
  forkTokenPermissions,
  isForkContext,
  isForkPullRequest,
} from "../../src/orchestrator/fork-pr";
import { expectToReject } from "../utils/assertions";

function octokitWith(get: () => Promise<unknown>): never {
  return { rest: { pulls: { get } } } as never;
}
const target = { owner: "acme", repo: "widgets", number: 7 };
const pr = (head: { full_name: string } | null): { data: unknown } => ({
  data: { head: { repo: head }, base: { repo: { full_name: "acme/widgets" } } },
});

describe("forkTokenPermissions", () => {
  it("requests only held keys, never contents write, and downgrades write to read", () => {
    const out = forkTokenPermissions({
      contents: "write",
      metadata: "read",
      issues: "read",
      pull_requests: "write",
      workflows: "write",
    });

    expect(out).toEqual({
      contents: "read",
      metadata: "read",
      issues: "read",
      pull_requests: "write",
    });
  });

  it("refuses when contents:read cannot be requested, since an empty set may not narrow the token", () => {
    expect(() => forkTokenPermissions(undefined)).toThrow("contents:read");
    expect(() => forkTokenPermissions({ issues: "write" })).toThrow("contents:read");
  });
});

describe("isForkPullRequest", () => {
  it("is false for a same-repo head", async () => {
    const get = mock(() => Promise.resolve(pr({ full_name: "acme/widgets" })));
    expect(await isForkPullRequest(octokitWith(get), target)).toBe(false);
  });

  it("is true for another repo and for a deleted head repo", async () => {
    const other = mock(() => Promise.resolve(pr({ full_name: "evil/widgets" })));
    const deleted = mock(() => Promise.resolve(pr(null)));
    expect(await isForkPullRequest(octokitWith(other), target)).toBe(true);
    expect(await isForkPullRequest(octokitWith(deleted), target)).toBe(true);
  });

  it("propagates a pulls.get failure", async () => {
    const get = mock(() => Promise.reject(new Error("boom")));
    await expectToReject(isForkPullRequest(octokitWith(get), target), "boom");
  });
});

describe("isForkContext", () => {
  it("never calls GitHub for a non-PR target", async () => {
    const get = mock(() => Promise.resolve(pr(null)));
    expect(
      await isForkContext(octokitWith(get), { owner: "acme", repo: "widgets", isPR: false }),
    ).toBe(false);
    expect(get).not.toHaveBeenCalled();
  });

  it("fails closed on a PR context without a number", async () => {
    const get = mock(() => Promise.resolve(pr(null)));
    await expectToReject(
      isForkContext(octokitWith(get), { owner: "acme", repo: "widgets", isPR: true }),
      "entityNumber",
    );
  });
});

describe("forkCheckViaApp", () => {
  it("uses the cached installation octokit", async () => {
    const get = mock(() => Promise.resolve(pr(null)));
    const getInstallationOctokit = mock(() => Promise.resolve(octokitWith(get)));
    const app = {
      octokit: {
        rest: { apps: { getRepoInstallation: () => Promise.resolve({ data: { id: 5 } }) } },
      },
      getInstallationOctokit,
    };

    expect(await forkCheckViaApp(() => app as never)(target)).toBe(true);
    expect(getInstallationOctokit).toHaveBeenCalledWith(5);
  });
});
