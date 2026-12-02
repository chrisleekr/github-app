import type { App, Octokit } from "octokit";

type Level = "read" | "write" | "admin";
const RANK: Record<Level, number> = { read: 0, write: 1, admin: 2 };

/** Ceiling for a fork run. Contents is never write so injected code cannot push. */
const FORK_PERMISSION_CEILING: Readonly<Record<string, Level>> = {
  contents: "read",
  metadata: "read",
  issues: "write",
  pull_requests: "write",
  checks: "read",
  actions: "read",
  statuses: "read",
};

/**
 * GitHub rejects a mint that asks for a permission the App lacks, so only keys
 * the installation holds are requested, each capped at the held level.
 */
export function forkTokenPermissions(
  held: Readonly<Record<string, string | undefined>> | undefined,
): Record<string, Level> {
  const out: Record<string, Level> = {};
  for (const [key, wanted] of Object.entries(FORK_PERMISSION_CEILING)) {
    const have = held?.[key];
    if (have !== "read" && have !== "write" && have !== "admin") continue;
    out[key] = RANK[have] < RANK[wanted] ? have : wanted;
  }
  // An empty or contents-less set may not narrow the token at all, so refuse rather than mint wide.
  if (out["contents"] !== "read")
    throw new Error("Fork token would not be limited to contents:read");
  return out;
}

/** A deleted head repo counts as a fork. Errors propagate so callers fail closed. */
export async function isForkPullRequest(
  octokit: Octokit,
  target: { readonly owner: string; readonly repo: string; readonly number: number },
): Promise<boolean> {
  const { data: pr } = await octokit.rest.pulls.get({
    owner: target.owner,
    repo: target.repo,
    pull_number: target.number,
  });
  return pr.head.repo === null || pr.head.repo.full_name !== pr.base.repo.full_name;
}

export type ForkCheck = (target: {
  readonly owner: string;
  readonly repo: string;
  readonly number: number;
}) => Promise<boolean>;

/** Fork check for call sites that only hold the App, using the cached installation octokit. */
export function forkCheckViaApp(getApp: () => App): ForkCheck {
  return async (target) => {
    const app = getApp();
    const { data: installation } = await app.octokit.rest.apps.getRepoInstallation({
      owner: target.owner,
      repo: target.repo,
    });
    return isForkPullRequest(await app.getInstallationOctokit(installation.id), target);
  };
}

/** Fork decision from a persisted context. Non-PR targets are never forks. */
export async function isForkContext(
  octokit: Octokit,
  context: {
    readonly owner: string;
    readonly repo: string;
    readonly isPR?: unknown;
    readonly entityNumber?: unknown;
  },
): Promise<boolean> {
  if (context.isPR !== true) return false;
  if (typeof context.entityNumber !== "number") throw new Error("PR context has no entityNumber");
  return isForkPullRequest(octokit, {
    owner: context.owner,
    repo: context.repo,
    number: context.entityNumber,
  });
}
