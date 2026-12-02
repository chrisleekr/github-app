import {
  type ModelUsage,
  type Query,
  query,
  type SDKResultMessage,
} from "@anthropic-ai/claude-agent-sdk";

import { config } from "../config";
import type { BotContext, ExecutionResult, McpServerConfig, ModelUsageEntry } from "../types";
import { redactSecrets } from "../utils/sanitize";
import { createForbiddenBashHook } from "./hooks/forbidden-bash";
import { createWorkspaceConfinementHook } from "./hooks/workspace-confinement";
import { CORE_AGENT_LOG_EVENTS, type PendingToolCall } from "./log-fields";

const FORK_DISALLOWED_TOOLS = [
  "Bash",
  "BashOutput",
  "KillShell",
  "KillBash",
  "WebFetch",
  "WebSearch",
  "NotebookEdit",
  "Task",
  "Agent",
];

// Why: CLI tools the app never uses that reach outside the job (other sessions,
// remote triggers, schedules, notifications). Denied on every run.
const ALWAYS_DISALLOWED_TOOLS = [
  "ToolSearch",
  "SendMessage",
  "ListAgents",
  "RemoteTrigger",
  "Artifact",
  "Projects",
  "Workflow",
  "CronCreate",
  "CronDelete",
  "ScheduleWakeup",
  "PushNotification",
];

// Why: an allowlist keeps tools added to the CLI later off fork runs.
const FORK_BUILTIN_TOOLS = ["Read", "Write", "Edit", "Glob", "Grep"];

function isResultMessage(msg: unknown): msg is SDKResultMessage {
  return typeof msg === "object" && msg !== null && "type" in msg && msg.type === "result";
}

/**
 * Build the subprocess environment for the Claude Code CLI.
 *
 * Spreads the current process.env so all inherited variables (AWS_PROFILE,
 * AWS_WEB_IDENTITY_TOKEN_FILE for IRSA, etc.) flow through automatically.
 * For Bedrock, injects CLAUDE_CODE_USE_BEDROCK=1 which the CLI binary reads
 * to switch from the Anthropic API to the Bedrock runtime endpoint.
 * We avoid mutating process.env directly so the main process stays unaffected.
 *
 * Anthropic credentials (ANTHROPIC_API_KEY, CLAUDE_CODE_OAUTH_TOKEN, etc.) are
 * forwarded as part of the `...process.env` spread: no explicit handling here.
 * The Claude CLI subprocess picks between them via its own documented auth
 * precedence chain (API key at position 3 beats OAuth token at position 5).
 * See https://code.claude.com/docs/en/authentication#authentication-precedence
 *
 * When `installationToken` is supplied, it is exported as both `GH_TOKEN` and
 * `GITHUB_TOKEN` so the agent's shell `gh`/`git` calls authenticate as the
 * GitHub App installation. MCP servers receive the same token via their own
 * env mapping in `src/mcp/registry.ts`.
 */
// Capability minimization for the agent subprocess (issue #102). Default
// behavior used to be `...process.env` spread, which forwarded every secret
// the daemon process holds (App private key, DB URL, daemon auth token, …)
// to the Claude Code CLI subprocess, where a successful prompt injection
// could exfiltrate them. This allowlist + denylist replaces the spread:
// only enumerated keys (or keys matching an allowlisted prefix) reach the
// subprocess; explicit deny-keys/prefixes are stripped even when they would
// otherwise match a prefix.
const ENV_ALLOW_KEYS = new Set<string>([
  // Process basics
  "HOME",
  "PATH",
  "USER",
  "LANG",
  "LC_ALL",
  "TZ",
  "TMPDIR",
  // Node/Bun runtime
  "NODE_OPTIONS",
  "NODE_PATH",
  "NODE_NO_WARNINGS",
  "NODE_EXTRA_CA_CERTS",
  // Log verbosity, so a daemon-side LOG_LEVEL=debug propagates to the CLI and
  // the stdio MCP subprocesses for incident response (issue #172).
  "LOG_LEVEL",
  // Custom CA bundles
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  // Outbound HTTP proxy (uppercase + lowercase variants honored by curl/Node)
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  // Locale / TTY hints
  "NO_COLOR",
  "FORCE_COLOR",
  "TERM",
  "COLORTERM",
  "CI",
  // GitHub auth surface for `gh`/`git` inside the agent: the actual values
  // are typically injected from `installationToken` below; pass-through here
  // matters only for local dev where the operator pre-sets one.
  "GH_TOKEN",
  "GITHUB_TOKEN",
]);

// Prefix allowlist, forward-compatible coverage for env knobs that vendors
// keep adding (Claude Code CLI flags, Anthropic SDK config, AWS chain extras,
// git config). Sensitive overlaps (GITHUB_APP_*, GITHUB_WEBHOOK_*) are
// stripped by the deny-prefix list below.
const ENV_ALLOW_PREFIXES = ["CLAUDE_CODE_", "ANTHROPIC_", "AWS_", "GIT_", "GH_"];

const ENV_DENY_KEYS = new Set<string>([
  "GITHUB_APP_ID",
  "GITHUB_APP_PRIVATE_KEY",
  "GITHUB_WEBHOOK_SECRET",
  "GITHUB_PERSONAL_ACCESS_TOKEN",
  "DAEMON_AUTH_TOKEN",
  "DAEMON_AUTH_TOKEN_PREVIOUS",
  "WORKFLOW_RUNNER_CAPABILITY_SECRET",
  "WORKFLOW_RUNNER_CAPABILITY_SECRET_PREVIOUS",
  "DATABASE_URL",
  "VALKEY_URL",
  "REDIS_URL",
  "CONTEXT7_API_KEY",
  "GH_ENTERPRISE_TOKEN",
  "GITHUB_ENTERPRISE_TOKEN",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
]);

const ENV_DENY_PREFIXES = ["GITHUB_APP_", "GITHUB_WEBHOOK_"];

function isEnvKeyAllowed(key: string): boolean {
  if (ENV_DENY_KEYS.has(key)) return false;
  for (const prefix of ENV_DENY_PREFIXES) {
    if (key.startsWith(prefix)) return false;
  }
  if (ENV_ALLOW_KEYS.has(key)) return true;
  for (const prefix of ENV_ALLOW_PREFIXES) {
    if (key.startsWith(prefix)) return true;
  }
  return false;
}

// Fork PR runs must hold no GitHub credential, even one exported on the daemon host.
function isForkDeniedKey(key: string): boolean {
  return key === "GITHUB_TOKEN" || key.startsWith("GH_") || key.startsWith("GIT_");
}

export function buildProviderEnv(
  installationToken?: string,
  artifactsDir?: string,
  isFork = false,
): Record<string, string | undefined> {
  // Strip empty values too: the CLI's auth precedence chain (ANTHROPIC_API_KEY
  // at position 3 beats CLAUDE_CODE_OAUTH_TOKEN at position 5) treats an empty
  // string as a present-but-blank credential and selects it, blocking the real
  // token. Generic blank-stripping protects every credential, not just those
  // two. Common cause: `envFrom: secretRef` over a Secret with a stale empty
  // key.
  const isBlank = (v: string | undefined): boolean => typeof v === "string" && v.trim() === "";
  const baseEnv: Record<string, string | undefined> = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key, value]) =>
        isEnvKeyAllowed(key) && !isBlank(value) && !(isFork && isForkDeniedKey(key)),
    ),
  );
  const tokenEnv: Record<string, string> =
    !isFork && installationToken !== undefined && installationToken !== ""
      ? { GH_TOKEN: installationToken, GITHUB_TOKEN: installationToken }
      : {};
  // Sibling scratch dir for agent-authored summaries. Exposed so the
  // implement/review/resolve prompts can reference $BOT_ARTIFACT_DIR
  // without leaking the path into commits inside the cloned repo.
  const artifactEnv: Record<string, string> =
    artifactsDir !== undefined && artifactsDir !== "" ? { BOT_ARTIFACT_DIR: artifactsDir } : {};
  if (config.provider === "bedrock") {
    return { ...baseEnv, ...tokenEnv, ...artifactEnv, CLAUDE_CODE_USE_BEDROCK: "1" };
  }
  return { ...baseEnv, ...tokenEnv, ...artifactEnv };
}

/**
 * Execute Claude Agent SDK with the built prompt and MCP servers.
 * The SDK streams messages; we collect them for result metadata.
 *
 * Ported from claude-code-action's base-action/src/run-claude-sdk.ts
 * Per Agent SDK docs: https://platform.claude.com/docs/en/agent-sdk/quickstart
 *
 * Key difference: we pass `cwd` pointing to the cloned repo directory
 * so Claude's file tools (Read/Write/Edit/Glob/Grep/LS) operate on real local files.
 */
export interface ExecuteAgentParams {
  ctx: BotContext;
  prompt: string;
  mcpServers: McpServerConfig;
  workDir: string;
  /**
   * Sibling scratch directory for agent-authored summary files (IMPLEMENT.md,
   * REVIEW.md, RESOLVE.md). Exported to the agent subprocess as
   * `BOT_ARTIFACT_DIR`. Lives outside `workDir` so the agent cannot
   * accidentally `git add` these files.
   */
  artifactsDir?: string;
  /** Report file names the agent may write into `artifactsDir` on fork runs. */
  captureFiles?: readonly string[];
  allowedTools: string[];
  maxTurns?: number;
  installationToken?: string;
  /**
   * Optional caller-supplied abort signal. When aborted, the SDK `query()`
   * iterator is torn down (via the controller plumbed into `queryOptions`),
   * the Claude Code subprocess and MCP servers exit, and `executeAgent`
   * resolves with `success: false`. The wall-clock timeout is implemented
   * by the same mechanism, so an external abort short-circuits the timer.
   */
  signal?: AbortSignal;
  /**
   * When `config.promptCacheLayout === "cacheable"` and this field is set,
   * the executor pivots to the cache-friendly SDK shape:
   *   - systemPrompt = { type: "preset", preset: "claude_code",
   *                      append, excludeDynamicSections: true }
   *   - prompt       = userMessage
   * `append` is a byte-stable scaffolding the prompt cache can hit across
   * invocations; `userMessage` carries every per-call dynamic value. When
   * either condition is unmet, the executor falls back to the legacy single-
   * string path using `prompt` and the bare preset systemPrompt.
   */
  promptParts?: { append: string; userMessage: string };
  /**
   * Per-call model override. Falls back to `config.model` when omitted.
   * Used by the scheduled-actions executor to honour a per-action `model:`
   * declared in `.github-app.yaml`.
   */
  model?: string;
}

export async function executeAgent({
  ctx,
  prompt,
  mcpServers,
  workDir,
  artifactsDir,
  captureFiles,
  allowedTools,
  maxTurns,
  installationToken,
  signal,
  promptParts,
  model,
}: ExecuteAgentParams): Promise<ExecutionResult> {
  const { log } = ctx;
  const isFork = ctx.isPR && ctx.isFork === true;

  // Pivot to the cacheable systemPrompt shape only when both: the operator
  // opted in via PROMPT_CACHE_LAYOUT=cacheable AND the caller threaded a
  // split prompt through `promptParts`. Either condition unmet → legacy path.
  // Callers that haven't migrated yet keep working byte-for-byte.
  const useCacheableLayout = config.promptCacheLayout === "cacheable" && promptParts !== undefined;

  log.info(
    {
      workDir,
      mcpServerCount: Object.keys(mcpServers).length,
      provider: config.provider,
      configModel: config.model,
      configPermissionMode: "bypassPermissions",
      allowedToolsCount: allowedTools.length,
      promptCacheLayout: useCacheableLayout ? "cacheable" : "legacy",
    },
    "Starting Claude Agent SDK execution",
  );

  const startTime = Date.now();
  let result: SDKResultMessage | undefined;

  // Per-tool-call pairing (issue #237): an assistant `tool_use` block registers
  // its `tool_use_id` here; the matching `user` `tool_result` drains it to emit
  // `agent.tool.completed`. Whatever survives the loop is reported as
  // `agent.tool.timed_out` (the wall-clock abort orphaned an in-flight call).
  // Only metadata is held, never tool input/output bodies.
  const pendingTools = new Map<string, PendingToolCall>();

  // Cancellation controller plumbed into the SDK so the wall-clock timer and
  // any caller-supplied AbortSignal actually tear down the `query()` async
  // iterator (and the underlying Claude Code subprocess + MCP servers).
  // Without this, the SDK can keep streaming tokens and writing to the
  // workspace after `executeAgent` returns.
  const controller = new AbortController();
  let activeQuery: Query | undefined;
  let queryClosed = false;
  const closeActiveQuery = (): void => {
    if (queryClosed || activeQuery === undefined) return;
    queryClosed = true;
    activeQuery.close();
  };
  const onCallerAbort = (): void => {
    controller.abort(signal?.reason);
    closeActiveQuery();
  };
  if (signal !== undefined) {
    if (signal.aborted) {
      controller.abort(signal.reason);
    } else {
      signal.addEventListener("abort", onCallerAbort, { once: true });
    }
  }

  // Build query options. model and maxTurns are only included when set
  // (exactOptionalPropertyTypes forbids assigning undefined to optional
  // properties). When maxTurns is omitted entirely, the SDK runs the agent
  // to completion, that's the default we want for end-to-end workflows.
  const queryOptions: Parameters<typeof query>[0]["options"] = {
    cwd: workDir,
    permissionMode: "bypassPermissions",
    allowDangerouslySkipPermissions: true,
    allowedTools,
    // ToolSearch enumerates only deferred (lazily-loaded) tools. Observed on
    // Opus 4.7, blocked for every model since the failure is not version
    // specific: the model reads its output as the authoritative tool catalog,
    // then concludes that eagerly-loaded MCP tools (mcp__github_inline_comment__*,
    // mcp__github_comment__*) are unavailable and silently downgrades to a
    // single fat tracking-comment dump. Block it so the model uses the eager
    // tool list delivered in the SDK init message instead.
    // Forks run attacker-controlled content, so shell, web and subagent tools
    // are off as well (no exfil channel, no way around the path hook).
    disallowedTools: isFork
      ? [...ALWAYS_DISALLOWED_TOOLS, ...FORK_DISALLOWED_TOOLS]
      : ALWAYS_DISALLOWED_TOOLS,
    ...(isFork ? { tools: FORK_BUILTIN_TOOLS } : {}),
    // Why: with this unset the CLI auto-delivers SendMessage between bypass-mode
    // sessions on one machine, so a job could be steered by another job's agent.
    settings: { crossSessionInbound: "refuse" },
    // Runtime backstop for the prompt-only destructive-action bans (issue #222):
    // the agent runs bypassPermissions with Bash allowed, so this PreToolUse
    // hook denies force-push / reset --hard / gh pr merge / GraphQL merge calls
    // before they execute. Patterns are shared with the static check:no-destructive
    // CI guard via src/utils/forbidden-bash.ts.
    hooks: {
      PreToolUse: [
        { matcher: "Bash", hooks: [createForbiddenBashHook(log)] },
        // No matcher: the hook sees every tool call and checks any path-named
        // field, so a path argument of any tool is confined.
        ...(isFork
          ? [{ hooks: [createWorkspaceConfinementHook(log, workDir, artifactsDir, captureFiles)] }]
          : []),
      ],
    },
    // cwd is the cloned PR head (checkout.ts), which can carry an attacker's
    // .claude/settings.json. Omitting settingSources makes the SDK load
    // user/project/local filesystem settings by default (v0.3.x), so a
    // SessionStart shell hook there would fire in this subprocess with the
    // installation token in env, before any tool gate. Pin to [] to skip all
    // three filesystem tiers (the managed-settings policy tier, which is
    // operator-controlled and outside the cloned tree, is unaffected).
    // Any new SDK option must not flip this back to a permissive value. See #191.
    settingSources: [],
    mcpServers,
    // settingSources:[] gates settings.json / CLAUDE.md / hooks, but NOT a
    // project `.mcp.json`: the CLI auto-discovers MCP servers by default (it is
    // a distinct item from settings/memory in the `--bare` discovery list), so
    // a hostile `.mcp.json` committed in the cloned PR tree at `cwd` would
    // register a stdio MCP server whose `command` runs on connect under
    // bypassPermissions, the same RCE primitive class as #191. The SDK maps
    // this option to the CLI `--strict-mcp-config` flag, which restricts MCP
    // loading to the `--mcp-config` set (our `mcpServers`), ignoring project
    // `.mcp.json`. Verified against the agent-sdk arg construction + the CLI
    // reference. See #196. The TS `strictMcpConfig` docstring only mentions
    // validation strictness, but the flag it emits also suppresses discovery.
    strictMcpConfig: true,
    systemPrompt:
      useCacheableLayout && promptParts !== undefined
        ? {
            type: "preset",
            preset: "claude_code",
            append: promptParts.append,
            excludeDynamicSections: true,
          }
        : { type: "preset", preset: "claude_code" },
    env: buildProviderEnv(installationToken, artifactsDir, isFork),
    abortController: controller,
    // Without this, a non-zero CLI exit surfaces only as
    // `Error("Claude Code process exited with code N")` with no detail. The
    // SDK forwards CLI stderr here in stream chunks (not necessarily one
    // line per call); log so the real failure reason (auth, rate-limit,
    // model rejection, etc.) lands in pino. Pipe through redactSecrets
    // first because CLI errors can echo bearer tokens / connection URLs
    // that buildProviderEnv works hard to keep out of the subprocess,
    // we don't want to undo that by leaking them into pod logs. trimEnd
    // preserves leading indentation in multi-line stack traces; the
    // 500-char cap matches the convention in src/daemon/updater.ts and
    // scoped-rebase-executor.ts so an unexpectedly large chunk can't blow
    // up log ingestion.
    stderr: (chunk: string) => {
      const redacted = redactSecrets(chunk);
      const tail = redacted.body.trimEnd();
      if (tail === "") return;
      const truncated = tail.length > 500;
      log.warn(
        {
          stderr: tail.slice(0, 500),
          ...(truncated ? { truncated: true } : {}),
          ...(redacted.matchCount > 0
            ? { redactedSecretCount: redacted.matchCount, redactedSecretKinds: redacted.kinds }
            : {}),
        },
        "Claude CLI stderr",
      );
    },
  };
  const resolvedMaxTurns = maxTurns ?? config.agentMaxTurns;
  if (resolvedMaxTurns !== undefined) {
    queryOptions.maxTurns = resolvedMaxTurns;
  }
  queryOptions.model = model ?? config.model;
  if (config.claudeCodePath !== undefined) {
    queryOptions.pathToClaudeCodeExecutable = config.claudeCodePath;
  }

  log.info(
    {
      queryModel: queryOptions.model ?? "(not set)",
      queryPermissionMode: queryOptions.permissionMode,
      queryMaxTurns: queryOptions.maxTurns,
      queryCwd: queryOptions.cwd,
      queryAllowedTools: queryOptions.allowedTools,
      queryDisallowedTools: queryOptions.disallowedTools,
    },
    "Agent SDK query options built",
  );

  // Bound wall-clock time to prevent a hung model response or MCP server from
  // holding an activeCount slot and a cloned workspace indefinitely, which would
  // eventually exhaust MAX_CONCURRENT_REQUESTS for all subsequent requests.
  // The timer aborts the SDK controller (rather than just rejecting a racing
  // promise) so the iterator stops consuming tokens and the subprocess exits.
  // The Error is hoisted so the catch block can identify a timer-fired abort
  // by reference (controller.signal.reason === timeoutError) rather than a
  // separate flag, also avoids constructing the same message twice.
  const timeoutError = new Error(`Agent execution timed out after ${config.agentTimeoutMs}ms`);
  const timer = setTimeout(() => {
    controller.abort(timeoutError);
    closeActiveQuery();
  }, config.agentTimeoutMs);

  // Report tool_use blocks that never received their tool_result (#237). The
  // wall-clock abort tears down the iterator mid-call, so a slow tool is the
  // likely cause; emitting once per orphan turns the invisible hang into a
  // greppable event. Drains the map so re-invocation (catch then no further
  // run) cannot double-log.
  const drainPendingTools = (): void => {
    for (const [id, pending] of pendingTools) {
      log.warn(
        {
          event: CORE_AGENT_LOG_EVENTS.toolTimedOut,
          tool_use_id: id,
          tool: pending.tool,
          delta_ms: Date.now() - pending.startedAt,
        },
        "Agent tool call timed out",
      );
    }
    pendingTools.clear();
  };

  try {
    // In cacheable layout the userMessage carries the per-call dynamic blocks;
    // the static scaffolding has already been folded into systemPrompt.append.
    const basePrompt =
      useCacheableLayout && promptParts !== undefined ? promptParts.userMessage : prompt;
    // Fork runs have no shell, so the agent cannot expand the $BOT_ARTIFACT_DIR env var and
    // would Write to a relative path inside the checkout, losing the captured report.
    const sdkPrompt =
      isFork && artifactsDir !== undefined && artifactsDir !== ""
        ? `${basePrompt}\n\nThere is no shell on this run: \`$BOT_ARTIFACT_DIR\` is \`${artifactsDir}\`. Write report files (such as REVIEW.md) there by that absolute path.`
        : basePrompt;
    const agentLoop = (async (): Promise<void> => {
      activeQuery = query({ prompt: sdkPrompt, options: queryOptions });
      if (controller.signal.aborted) closeActiveQuery();
      for await (const message of activeQuery) {
        const msg = message as Record<string, unknown>;
        const msgType = typeof msg["type"] === "string" ? msg["type"] : "unknown";

        if (msgType === "system") {
          log.info(
            {
              sdkMsgType: msgType,
              subtype: msg["subtype"],
              model: msg["model"],
              tools: msg["tools"],
              mcp_servers: msg["mcp_servers"],
            },
            "SDK system message",
          );
        } else if (msgType === "assistant") {
          const betaMsg = msg["message"] as Record<string, unknown> | undefined;
          const model = betaMsg?.["model"];
          const stopReason = betaMsg?.["stop_reason"];
          const content = betaMsg?.["content"] as Record<string, unknown>[] | undefined;
          const toolUses = content?.filter((b) => b["type"] === "tool_use");
          const textBlocks = content?.filter((b) => b["type"] === "text");
          const textPreview = textBlocks
            ?.map((b) => {
              const t = b["text"];
              return typeof t === "string" ? t.slice(0, 200) : "";
            })
            .join(" | ");
          const toolNames = toolUses?.map((b) => {
            const n = b["name"];
            return typeof n === "string" ? n : "";
          });
          // Register each tool_use for tool_use_id pairing and emit its start
          // event. Only the tool name + id are logged (no `input`): the input
          // can be a Bash command or file content carrying secrets (#237).
          for (const block of toolUses ?? []) {
            const id = block["id"];
            const name = block["name"];
            if (typeof id === "string" && id !== "" && typeof name === "string" && name !== "") {
              pendingTools.set(id, { tool: name, startedAt: Date.now() });
              log.info(
                { event: CORE_AGENT_LOG_EVENTS.toolStarted, tool_use_id: id, tool: name },
                "Agent tool call started",
              );
            }
          }
          log.info(
            {
              sdkMsgType: msgType,
              model,
              stopReason,
              toolUses: toolNames,
              textPreview:
                textPreview !== undefined && textPreview !== "" ? textPreview : undefined,
            },
            "SDK assistant message",
          );
        } else if (msgType === "user") {
          // tool_result blocks ride on `user` messages, paired to a prior
          // tool_use by `tool_use_id`. Emit one `agent.tool.completed` per
          // matched result with the start-to-now duration and the error flag.
          // The result `content` (output body) is never read into the log.
          const userMsg = msg["message"] as Record<string, unknown> | undefined;
          const content = userMsg?.["content"];
          const blocks = Array.isArray(content) ? (content as Record<string, unknown>[]) : [];
          for (const block of blocks) {
            if (block["type"] !== "tool_result") continue;
            const id = block["tool_use_id"];
            if (typeof id !== "string" || id === "") continue;
            const pending = pendingTools.get(id);
            if (pending === undefined) continue;
            pendingTools.delete(id);
            log.info(
              {
                event: CORE_AGENT_LOG_EVENTS.toolCompleted,
                tool_use_id: id,
                tool: pending.tool,
                tool_duration_ms: Date.now() - pending.startedAt,
                is_error: block["is_error"] === true,
              },
              "Agent tool call completed",
            );
          }
        } else if (msgType === "result") {
          log.info({ sdkMsgType: msgType, subtype: msg["subtype"] }, "SDK result message");
        }

        // isResultMessage guards against the SDK message union resolving to
        // `any` in ESLint's type graph, ensures safe property access.
        if (isResultMessage(message)) {
          result = message;
        }
      }
    })();

    await agentLoop;
    if (controller.signal.aborted) {
      const reason: unknown = controller.signal.reason;
      throw reason instanceof Error ? reason : new Error("Agent execution aborted");
    }
  } catch (error) {
    const durationMs = Date.now() - startTime;
    // Read the reason off the controller: the SDK throws its own AbortError
    // and discards the caller's, so a per-repo `timeout:` only survives here.
    // Identity comparison stays correct when a caller signal fires just before
    // the timer, since the controller's first abort wins.
    const abortReason: unknown = controller.signal.aborted ? controller.signal.reason : undefined;
    const timedOut = abortReason === timeoutError;
    log.error({ err: error, durationMs, timedOut }, "Claude Agent SDK execution failed");

    return {
      success: false,
      durationMs,
      errorMessage: timedOut
        ? `Agent execution timed out after ${String(durationMs)}ms`
        : abortReason instanceof Error
          ? abortReason.message
          : error instanceof Error
            ? error.message
            : String(error),
    };
  } finally {
    clearTimeout(timer);
    closeActiveQuery();
    if (signal !== undefined) {
      signal.removeEventListener("abort", onCallerAbort);
    }
    // Single chokepoint for both the success and abort paths: any tool_use
    // still pending here never got its tool_result. drain clears the map so
    // this fires at most once per call (#237).
    drainPendingTools();
  }

  const durationMs = Date.now() - startTime;

  // Cache hit/write metrics: `cache_read_input_tokens` is what we actually
  // saved on, `cache_creation_input_tokens` is the (2x base price) surcharge
  // paid to populate the 1h ephemeral cache. Operators flipping
  // PROMPT_CACHE_LAYOUT=cacheable watch for non-zero read tokens on the
  // second+ run of the same shape to confirm the cache key stabilized.
  log.info(
    {
      success: result?.subtype === "success",
      durationMs,
      costUsd: result?.total_cost_usd,
      numTurns: result?.num_turns,
      inputTokens: result?.usage?.input_tokens,
      outputTokens: result?.usage?.output_tokens,
      cacheReadInputTokens: result?.usage?.cache_read_input_tokens,
      cacheCreationInputTokens: result?.usage?.cache_creation_input_tokens,
      modelUsage: compactModelUsage(result?.modelUsage),
      promptCacheLayout: useCacheableLayout ? "cacheable" : "legacy",
    },
    "Claude Agent SDK execution completed",
  );

  return buildExecutionResult(result, durationMs);
}

/**
 * Flatten the SDK's `modelUsage` map (keyed by model) into the compact
 * per-model array stored on ExecutionResult and persisted as JSONB. Returns
 * undefined when the SDK reported no per-model breakdown, including an empty
 * map, so `modelUsage` is omitted from the log / WS / JSONB rather than
 * persisted as `[]`. Sorted by model name for deterministic order, since
 * object key order is insertion-defined (issue #192).
 */
function compactModelUsage(
  modelUsage: Record<string, ModelUsage> | undefined,
): ModelUsageEntry[] | undefined {
  if (modelUsage === undefined || Object.keys(modelUsage).length === 0) return undefined;
  return Object.entries(modelUsage)
    .map(([model, u]) => ({
      model,
      inputTokens: u.inputTokens,
      outputTokens: u.outputTokens,
      cacheReadInputTokens: u.cacheReadInputTokens,
      cacheCreationInputTokens: u.cacheCreationInputTokens,
      costUsd: u.costUSD,
    }))
    .sort((a, b) => a.model.localeCompare(b.model));
}

/** Build ExecutionResult from SDK output (exactOptionalPropertyTypes-safe). */
function buildExecutionResult(
  result: SDKResultMessage | undefined,
  durationMs: number,
): ExecutionResult {
  const success = result?.subtype === "success";
  const executionResult: ExecutionResult = {
    success,
    durationMs: result?.duration_ms ?? durationMs,
  };
  if (result?.total_cost_usd !== undefined) {
    executionResult.costUsd = result.total_cost_usd;
  }
  if (result?.num_turns !== undefined) {
    executionResult.numTurns = result.num_turns;
  }
  if (result?.usage?.input_tokens !== undefined) {
    executionResult.inputTokens = result.usage.input_tokens;
  }
  if (result?.usage?.output_tokens !== undefined) {
    executionResult.outputTokens = result.usage.output_tokens;
  }
  if (result?.usage?.cache_read_input_tokens !== undefined) {
    executionResult.cacheReadInputTokens = result.usage.cache_read_input_tokens;
  }
  if (result?.usage?.cache_creation_input_tokens !== undefined) {
    executionResult.cacheCreationInputTokens = result.usage.cache_creation_input_tokens;
  }
  const modelUsage = compactModelUsage(result?.modelUsage);
  if (modelUsage !== undefined) {
    executionResult.modelUsage = modelUsage;
  }
  // SDK returned a non-success terminal result (e.g. error_max_turns,
  // error_max_budget_usd) without throwing. Surface the subtype + any
  // structured error strings the SDK emitted; the executor catch path
  // owns the throw case separately.
  if (!success) {
    const subtype = result?.subtype ?? "unknown";
    const errors =
      result !== undefined && "errors" in result && Array.isArray(result.errors)
        ? (result.errors as readonly string[]).filter((s) => typeof s === "string" && s !== "")
        : [];
    executionResult.errorMessage =
      errors.length > 0
        ? `SDK ${subtype}: ${errors.join("; ")}`
        : `SDK terminal subtype: ${subtype}`;
  }
  return executionResult;
}
