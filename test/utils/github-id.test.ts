import { describe, expect, it } from "bun:test";

import { toGithubId } from "../../src/utils/github-id";

describe("toGithubId", () => {
  it("passes a number through", () => {
    expect(toGithubId(3_456_789_012)).toBe(3_456_789_012);
  });

  it("converts a bigint within the safe range", () => {
    expect(toGithubId(BigInt(Number.MAX_SAFE_INTEGER))).toBe(Number.MAX_SAFE_INTEGER);
  });

  it("throws instead of rounding an ID above 2^53", () => {
    expect(() => toGithubId(2n ** 53n + 1n)).toThrow(RangeError);
  });
});
