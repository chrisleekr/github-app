import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "bun:test";

import { createWorkspaceConfinementHook } from "../../../src/core/hooks/workspace-confinement";
import { makeSilentLogger } from "../../factories";

const base = realpathSync(mkdtempSync(join(tmpdir(), "confine-")));
const workDir = join(base, "repo");
const artifactsDir = `${workDir}-artifacts`;
const outside = join(base, "outside");
mkdirSync(workDir);
mkdirSync(artifactsDir);
mkdirSync(outside);
writeFileSync(join(workDir, "ok.ts"), "x");
writeFileSync(join(outside, "secret.txt"), "s");
symlinkSync(outside, join(workDir, "link-dir"));
symlinkSync(join(outside, "missing.txt"), join(workDir, "dangling"));

afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

const hook = createWorkspaceConfinementHook(makeSilentLogger(), workDir, artifactsDir, [
  "REVIEW.md",
]);

async function decision(tool: string, toolInput: Record<string, unknown>): Promise<string> {
  const out = (await hook(
    {
      hook_event_name: "PreToolUse",
      tool_name: tool,
      tool_input: toolInput,
      tool_use_id: "t1",
    } as unknown as Parameters<typeof hook>[0],
    "t1",
    { signal: new AbortController().signal },
  )) as { hookSpecificOutput?: { permissionDecision?: string } };
  return out.hookSpecificOutput?.permissionDecision ?? "allow";
}

describe("workspace-confinement hook", () => {
  it.each([
    ["/proc/self/environ"],
    [join(artifactsDir, ".daemon-actions.json")],
    [`${workDir}.cred.sh`],
    ["../x"],
    [join(workDir, "link-dir", "secret.txt")],
    ["link-dir/secret.txt"],
    ["dangling"],
    ["~/.ssh/id_rsa"],
  ])("denies Read of %s", async (file_path) => {
    expect(await decision("Read", { file_path })).toBe("deny");
  });

  it("checks any path-named field, including arrays and *_dir keys", async () => {
    expect(await decision("Foo", { local_path: "/proc/self/environ" })).toBe("deny");
    expect(await decision("Foo", { file_paths: ["ok.ts", "/proc/self/environ"] })).toBe("deny");
    expect(await decision("Foo", { out_dir: "/etc" })).toBe("deny");
    expect(await decision("Foo", { file_paths: ["ok.ts"], out_dir: "sub" })).toBe("allow");
  });

  it.each([
    [".git/config"],
    [".GIT/config"],
    ["sub/.git/hooks/pre-commit"],
    [join(workDir, ".Git", "x")],
  ])("denies Write to %s", async (file_path) => {
    expect(await decision("Write", { file_path })).toBe("deny");
    expect(await decision("Edit", { file_path })).toBe("deny");
  });

  it("still allows an in-repo write and reading .gitignore", async () => {
    expect(await decision("Write", { file_path: "src/new.ts" })).toBe("allow");
    expect(await decision("Write", { file_path: ".gitignore" })).toBe("allow");
  });

  it("denies Write through a symlinked directory to a new file", async () => {
    expect(await decision("Write", { file_path: join(workDir, "link-dir", "new.txt") })).toBe(
      "deny",
    );
  });

  it("denies an absolute Glob pattern and a Grep path outside the checkout", async () => {
    expect(await decision("Glob", { pattern: "/etc/*" })).toBe("deny");
    expect(await decision("Glob", { pattern: "../**/*" })).toBe("deny");
    expect(await decision("Grep", { pattern: "x", path: outside })).toBe("deny");
    expect(await decision("NotebookEdit", { notebook_path: "/etc/n.ipynb" })).toBe("deny");
  });

  it("allows in-checkout reads, new files and relative paths", async () => {
    expect(await decision("Read", { file_path: join(workDir, "ok.ts") })).toBe("allow");
    expect(await decision("Read", { file_path: "ok.ts" })).toBe("allow");
    expect(await decision("Write", { file_path: join(workDir, "src", "new", "f.ts") })).toBe(
      "allow",
    );
    expect(await decision("Glob", { pattern: "**/*.ts" })).toBe("allow");
    expect(await decision("Grep", { pattern: "x" })).toBe("allow");
  });

  it("allows Write and Edit to a capture file in the artifacts dir only", async () => {
    expect(await decision("Write", { file_path: join(artifactsDir, "REVIEW.md") })).toBe("allow");
    expect(await decision("Edit", { file_path: join(artifactsDir, "REVIEW.md") })).toBe("allow");
    expect(await decision("Read", { file_path: join(artifactsDir, "REVIEW.md") })).toBe("deny");
    expect(await decision("Write", { file_path: join(artifactsDir, ".daemon-actions.json") })).toBe(
      "deny",
    );
  });
});
