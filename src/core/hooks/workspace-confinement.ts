import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";

import type { HookCallback, PreToolUseHookInput } from "@anthropic-ai/claude-agent-sdk";

import type { Logger } from "../../logger";

// Why: matching by key name covers path arguments of tools added to the CLI later.
const PATH_KEY = /path|(^|_)dir$/i;
const WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);

/**
 * Resolve symlinks for a path that may not exist yet: realpath the nearest
 * existing ancestor and rejoin the rest. Returns null for a dangling symlink,
 * because a write through it would land wherever the link points.
 */
function realResolve(p: string): string | null {
  const rest: string[] = [];
  let cur = p;
  for (;;) {
    try {
      return join(realpathSync(cur), ...rest.reverse());
    } catch {
      try {
        lstatSync(cur);
        return null;
      } catch {
        // Nothing at this path, climb to the parent.
      }
      const parent = dirname(cur);
      if (parent === cur) return p;
      rest.push(basename(cur));
      cur = parent;
    }
  }
}

function isInside(realRoot: string, target: string): boolean {
  const rel = relative(realRoot, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * Fork content is attacker-controlled and the agent runs under
 * `bypassPermissions`, so a prompt-injected agent could read daemon secrets
 * (`/proc/self/environ`, `${workDir}.cred.sh`, the sibling artifacts dir) or
 * write outside the checkout. This PreToolUse hook compares resolved paths
 * (never string prefixes, since `${workDir}-artifacts` shares the prefix) and
 * denies anything outside the checkout. Only Write/Edit to a captured report
 * file in `artifactsDir` is allowed, because the pipeline reads it from there.
 *
 * Limit: a relative Glob pattern using brace expansion to reach an absolute
 * path is not parsed. Glob only lists names, and Read still goes through this hook.
 */
export function createWorkspaceConfinementHook(
  log: Logger,
  workDir: string,
  artifactsDir: string | undefined,
  captureFiles: readonly string[] = [],
): HookCallback {
  const realWorkDir = realResolve(workDir) ?? workDir;
  const allowedWrites = new Set(
    artifactsDir === undefined ? [] : captureFiles.map((name) => join(artifactsDir, name)),
  );

  const isOutside = (raw: string): boolean => {
    // `..` is rejected lexically: normalizing it before realpath would
    // disagree with the OS when a symlink precedes it.
    if (raw.startsWith("~") || raw.split(/[\\/]/).includes("..")) return true;
    const abs = isAbsolute(raw) ? raw : join(realWorkDir, raw);
    const real = realResolve(abs);
    return real === null || !isInside(realWorkDir, real);
  };

  const deny = (tool: string): ReturnType<HookCallback> => {
    // Never log the path: it is attacker-chosen and may embed secrets.
    log.warn(
      { event: "agent.hook.denied", tool, rule: "workspace-confinement" },
      "Blocked file access outside the checkout",
    );
    return Promise.resolve({
      hookSpecificOutput: {
        hookEventName: "PreToolUse" as const,
        permissionDecision: "deny" as const,
        permissionDecisionReason:
          "Blocked by workspace-confinement hook: path is outside the checkout",
      },
    });
  };

  return (input, _toolUseId, _opts) => {
    if (input.hook_event_name !== "PreToolUse") return Promise.resolve({});
    const pre: PreToolUseHookInput = input;
    const ti: unknown = pre.tool_input;
    if (typeof ti !== "object" || ti === null) return Promise.resolve({});
    const fields = ti as Record<string, unknown>;

    const targets: string[] = [];
    for (const [key, v] of Object.entries(fields)) {
      if (!PATH_KEY.test(key)) continue;
      if (typeof v === "string" && v !== "") targets.push(v);
      else if (Array.isArray(v)) {
        for (const item of v) if (typeof item === "string" && item !== "") targets.push(item);
      }
    }
    const pattern = fields["pattern"];
    if (
      pre.tool_name === "Glob" &&
      typeof pattern === "string" &&
      (isAbsolute(pattern) || pattern.includes(".."))
    ) {
      targets.push(pattern);
    }

    // Why: a write into .git can set core.fsmonitor or hooks that run later.
    const isWrite = WRITE_TOOLS.has(pre.tool_name);
    const denied = targets.some(
      (t) =>
        (isWrite && t.split(/[\\/]/).some((seg) => seg.toLowerCase() === ".git")) ||
        (!(isWrite && isAbsolute(t) && allowedWrites.has(t)) && isOutside(t)),
    );
    return denied ? deny(pre.tool_name) : Promise.resolve({});
  };
}
