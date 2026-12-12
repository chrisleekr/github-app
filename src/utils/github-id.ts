/**
 * Narrows a GitHub REST resource ID to `number`.
 *
 * Octokit parses responses with `json-with-bigint`, which returns `bigint` only for
 * integers above `Number.MAX_SAFE_INTEGER`, so its types say `number | bigint`.
 * GitHub IDs are far below 2^53 today. Throw rather than round, because a rounded ID
 * would edit or match the wrong comment.
 */
export function toGithubId(id: number | bigint): number {
  const n = Number(id);
  if (!Number.isSafeInteger(n)) throw new RangeError(`GitHub ID ${String(id)} exceeds 2^53`);
  return n;
}
