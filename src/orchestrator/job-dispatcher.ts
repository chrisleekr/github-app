import { config } from "../config";
import { logger } from "../logger";
import type { DaemonCapabilities, PendingOffer } from "../shared/daemon-types";
import {
  type AgentPolicy,
  createMessageEnvelope,
  type ScopedJobContext,
} from "../shared/ws-messages";
import { getConnections, getDaemonInfo, isDaemonDraining } from "./connection-handler";
import { getActiveDaemons, getDaemonActiveJobs } from "./daemon-registry";
import { markExecutionFailed, markExecutionOffered, requeueExecution } from "./history";
import {
  isScopedJob,
  type QueuedJob,
  QueuedJobSchema,
  requeueJob,
  type ScopedQueuedJob,
} from "./job-queue";
import { DISPATCHER_LOG_EVENTS } from "./log-fields";

// In-memory pending offers (keyed by offerId)

const pendingOffers = new Map<string, PendingOffer>();

export function getPendingOffer(offerId: string): PendingOffer | undefined {
  return pendingOffers.get(offerId);
}

export function removePendingOffer(offerId: string): void {
  const offer = pendingOffers.get(offerId);
  if (offer !== undefined) {
    clearTimeout(offer.timer);
    pendingOffers.delete(offerId);
  }
}

// Tool requirement inference (R-007)

const BASELINE_TOOLS = ["git", "bun", "node"];

/**
 * Infer required tools from job metadata (labels + trigger body keywords).
 */
export function inferRequiredTools(labels: string[], triggerBody: string): string[] {
  const tools = new Set(BASELINE_TOOLS);

  // Label-based inference (e.g., "bot:docker" -> docker)
  for (const label of labels) {
    const lower = label.toLowerCase();
    if (lower.includes("docker")) tools.add("docker");
    if (lower.includes("python")) tools.add("python3");
    if (lower.includes("aws")) tools.add("aws");
    if (lower.includes("make")) tools.add("make");
  }

  const bodyLower = triggerBody.toLowerCase();
  if (bodyLower.includes("docker") || bodyLower.includes("container")) tools.add("docker");
  if (bodyLower.includes("python")) tools.add("python3");
  if (bodyLower.includes("curl")) tools.add("curl");
  if (bodyLower.includes("makefile") || bodyLower.includes("make ")) tools.add("make");

  return [...tools];
}

// Daemon selection (R-007, FM-10)

/**
 * Check if a daemon has the required tools as functional.
 */
function hasRequiredTools(capabilities: DaemonCapabilities, requiredTools: string[]): boolean {
  const functionalTools = new Set<string>();
  for (const tool of capabilities.cliTools) {
    if (tool.functional) functionalTools.add(tool.name);
  }
  for (const tool of capabilities.packageManagers) {
    if (tool.functional) functionalTools.add(tool.name);
  }
  for (const tool of capabilities.shells) {
    if (tool.functional) functionalTools.add(tool.name);
  }
  // Container runtime counts as "docker" or "podman"
  if (capabilities.containerRuntime?.daemonRunning === true) {
    functionalTools.add(capabilities.containerRuntime.name);
  }

  return requiredTools.every((t) => functionalTools.has(t));
}

/**
 * Select the best daemon for a job offer.
 * Strategy: capability match -> filter draining -> ephemeral preference -> least loaded.
 */
export async function selectDaemon(requiredTools: string[]): Promise<string | null> {
  const activeDaemonIds = await getActiveDaemons();
  if (activeDaemonIds.length === 0) return null;

  const candidates: {
    id: string;
    activeJobs: number;
    ephemeral: boolean;
  }[] = [];

  for (const daemonId of activeDaemonIds) {
    if (isDaemonDraining(daemonId)) continue;

    const info = getDaemonInfo(daemonId);
    if (info === undefined) continue;
    if (info.status !== "active") continue;

    // Capability match
    if (!hasRequiredTools(info.capabilities, requiredTools)) continue;

    // eslint-disable-next-line no-await-in-loop
    const activeJobs = await getDaemonActiveJobs(daemonId);

    candidates.push({
      id: daemonId,
      activeJobs,
      ephemeral: info.capabilities.ephemeral,
    });
  }

  if (candidates.length === 0) return null;

  // Sort: prefer non-ephemeral for complex jobs, then least loaded
  // Phase 2 without triage: all jobs are treated as complex (maxTurns > 30)
  candidates.sort((a, b) => {
    // Prefer non-ephemeral
    if (a.ephemeral !== b.ephemeral) return a.ephemeral ? 1 : -1;
    // Then least loaded
    return a.activeJobs - b.activeJobs;
  });

  return candidates[0]?.id ?? null;
}

// Offer protocol (FR-010a)

/**
 * Dispatch a job to a daemon via the offer/accept/reject protocol.
 * Returns true if the job was offered to a daemon, false if no daemon available.
 *
 * Workflow runs have their own isolated runner protocol and are rejected here.
 */
export async function dispatchJob(job: QueuedJob): Promise<boolean> {
  if (job.kind === "workflow-run") {
    throw new Error("workflow-run jobs require an isolated workflow runner");
  }
  const requiredTools = inferRequiredTools(job.labels, job.triggerBodyPreview);
  const daemonId = await selectDaemon(requiredTools);
  const fleetSize = getConnections().size;

  logger.debug(
    {
      kind: job.kind,
      deliveryId: job.deliveryId,
      requiredTools,
      fleetSize,
      selectedDaemon: daemonId,
    },
    "dispatchJob: selectDaemon result",
  );

  if (daemonId === null) {
    logger.info(
      {
        event: DISPATCHER_LOG_EVENTS.no_eligible_daemon,
        kind: job.kind,
        deliveryId: job.deliveryId,
        fleetSize,
        requiredTools,
        // Clamp guards the rare clock-skew case where a requeue's Date.now()
        // ran slightly behind the producer's (issue #200).
        queue_wait_ms: Math.max(0, Date.now() - job.enqueuedAt),
      },
      "dispatchJob: no daemon available, caller should enqueue or retry",
    );
    return false; // Caller handles FM-3 fallback
  }

  const connections = getConnections();
  const ws = connections.get(daemonId);
  if (ws === undefined) {
    logger.warn({ daemonId }, "Selected daemon has no active connection");
    return false;
  }

  const offerId = crypto.randomUUID();

  const offerOutcome = await markExecutionOffered(job.deliveryId, daemonId);
  if (offerOutcome === "daemon-inactive") return false;
  if (offerOutcome === "stale") {
    logger.info(
      { deliveryId: job.deliveryId, daemonId },
      "Execution receipt was no longer queued; consuming stale queue copy",
    );
    return true;
  }

  // The close callback removes the socket synchronously before its durable
  // cleanup starts. Recheck after the DB await so no offer is assigned to a
  // connection that disappeared while the receipt was being fenced.
  if (connections.get(daemonId) !== ws) {
    const requeued = await requeueExecution(job.deliveryId);
    return !requeued;
  }

  const envelope = isScopedJob(job)
    ? buildScopedJobOfferEnvelope(offerId, job)
    : {
        type: "job:offer",
        ...createMessageEnvelope(offerId),
        payload: {
          deliveryId: job.deliveryId,
          repoOwner: job.repoOwner,
          repoName: job.repoName,
          entityNumber: job.entityNumber,
          isPR: job.isPR,
          eventName: job.eventName,
          triggerUsername: job.triggerUsername,
          labels: job.labels,
          triggerBodyPreview: job.triggerBodyPreview,
          requiredTools,
        },
      };
  let sent: number;
  try {
    sent = ws.sendText(JSON.stringify(envelope));
  } catch (err) {
    logger.warn({ err, daemonId, deliveryId: job.deliveryId }, "Daemon offer send threw");
    const requeued = await requeueExecution(job.deliveryId);
    return !requeued;
  }
  if (sent === 0) {
    logger.warn({ daemonId, deliveryId: job.deliveryId }, "Daemon offer frame was dropped");
    const requeued = await requeueExecution(job.deliveryId);
    return !requeued;
  }

  const timer = setTimeout(() => {
    void handleOfferTimeout(offerId);
  }, config.offerTimeoutMs);

  pendingOffers.set(offerId, {
    offerId,
    deliveryId: job.deliveryId,
    daemonId,
    timer,
    offeredAt: Date.now(),
    retryCount: job.retryCount,
    repoOwner: job.repoOwner,
    repoName: job.repoName,
    entityNumber: job.entityNumber,
    isPR: job.isPR,
    eventName: job.eventName,
    triggerUsername: job.triggerUsername,
    labels: job.labels,
    triggerBodyPreview: job.triggerBodyPreview,
    ...(isScopedJob(job) ? { scoped: job } : {}),
  });

  logger.info(
    {
      event: DISPATCHER_LOG_EVENTS.offer_sent,
      kind: job.kind,
      deliveryId: job.deliveryId,
      daemonId,
      offerId,
      fleetSize,
      requiredTools,
      // Per-attempt enqueue->offer wait. Clamp guards clock-skew on requeue
      // (issue #200).
      queue_wait_ms: Math.max(0, Date.now() - job.enqueuedAt),
    },
    "Job offered to daemon",
  );

  return true;
}

/**
 * Build the `scoped-job:offer` envelope from a scoped queue payload. The
 * shape mirrors `contracts/ws-messages.md`: only the per-kind discriminating
 * fields are included so the daemon can route via Zod discriminated-union
 * parse before any executor runs.
 */
function buildScopedJobOfferEnvelope(
  offerId: string,
  job: ScopedQueuedJob,
): Record<string, unknown> {
  const base = {
    type: "scoped-job:offer" as const,
    ...createMessageEnvelope(offerId),
  };
  switch (job.kind) {
    case "scoped-rebase":
      return {
        ...base,
        payload: {
          jobKind: job.kind,
          deliveryId: job.deliveryId,
          installationId: job.installationId,
          owner: job.repoOwner,
          repo: job.repoName,
          prNumber: job.prNumber,
          triggerCommentId: job.triggerCommentId,
          enqueuedAt: job.enqueuedAt,
        },
      };
    case "scoped-fix-thread":
      return {
        ...base,
        payload: {
          jobKind: job.kind,
          deliveryId: job.deliveryId,
          installationId: job.installationId,
          owner: job.repoOwner,
          repo: job.repoName,
          prNumber: job.prNumber,
          threadRef: job.threadRef,
          triggerCommentId: job.triggerCommentId,
          enqueuedAt: job.enqueuedAt,
        },
      };
    case "scoped-open-pr":
      return {
        ...base,
        payload: {
          jobKind: job.kind,
          deliveryId: job.deliveryId,
          installationId: job.installationId,
          owner: job.repoOwner,
          repo: job.repoName,
          issueNumber: job.issueNumber,
          triggerCommentId: job.triggerCommentId,
          enqueuedAt: job.enqueuedAt,
          verdictSummary: job.verdictSummary,
        },
      };
    case "scheduled-action":
      return {
        ...base,
        payload: {
          jobKind: job.kind,
          deliveryId: job.deliveryId,
          installationId: job.installationId,
          owner: job.repoOwner,
          repo: job.repoName,
          actionName: job.actionName,
          cronSlotIso: job.cronSlotIso,
          promptText: job.promptText,
          ...(job.model !== undefined ? { model: job.model } : {}),
          ...(job.maxTurns !== undefined ? { maxTurns: job.maxTurns } : {}),
          ...(job.timeoutMs !== undefined ? { timeoutMs: job.timeoutMs } : {}),
          ...(job.allowedTools !== undefined ? { allowedTools: job.allowedTools } : {}),
          autoMerge: job.autoMerge,
          enqueuedAt: job.enqueuedAt,
        },
      };
  }
}

/**
 * Handle offer timeout: daemon didn't respond within offerTimeoutMs.
 * Re-queue or fail the job.
 */
async function handleOfferTimeout(offerId: string): Promise<void> {
  const offer = pendingOffers.get(offerId);
  if (offer === undefined) return; // Already handled (accepted or rejected)

  pendingOffers.delete(offerId);

  logger.warn(
    {
      event: DISPATCHER_LOG_EVENTS.offer_timed_out,
      deliveryId: offer.deliveryId,
      daemonId: offer.daemonId,
      offerId,
      offer_latency_ms: Date.now() - offer.offeredAt,
    },
    "Job offer timed out",
  );

  // Re-queue the execution
  await requeueExecution(offer.deliveryId);

  const job = reconstructJobFromOffer(offer);
  if (job === null) {
    await markExecutionFailed(
      offer.deliveryId,
      "PendingOffer.scoped failed re-validation, refusing legacy fallback dispatch",
    );
    return;
  }

  const requeued = await requeueJob(job);
  if (!requeued) {
    await markJobTerminallyFailed(job, "All daemons rejected or timed out after maximum retries");
  }
}

/**
 * Reconstruct a `QueuedJob` from the in-memory `PendingOffer` so the same
 * payload can be re-queued on reject/timeout. Scoped offers preserve the
 * original scoped queue payload verbatim: every per-kind field survives the
 * round-trip so re-dispatch keeps the same daemon contract.
 *
 * `offer.scoped` is typed `unknown` in shared/daemon-types so the shared
 * module does not import orchestrator-only Zod schemas. The dispatcher
 * always stores `ScopedQueuedJob` shapes there, but a malformed write or a
 * test harness mutation would slip through; re-validate with the discriminated
 * union before casting so the failure surfaces at the queue boundary instead
 * of inside an async timeout/reject path.
 */
function reconstructJobFromOffer(offer: PendingOffer): QueuedJob | null {
  if (offer.scoped !== undefined) {
    const reparsed = QueuedJobSchema.safeParse(offer.scoped);
    if (!reparsed.success || !isScopedJob(reparsed.data)) {
      logger.error(
        {
          offerId: offer.offerId,
          deliveryId: offer.deliveryId,
          issues: reparsed.success ? "shape-not-scoped" : reparsed.error.issues,
        },
        "PendingOffer.scoped failed re-validation, failing job (do not fall back to legacy reconstruct)",
      );
      // Fail closed: a corrupted scoped offer must NOT be reconstructed as a
      // legacy job: that would dispatch the wrong job kind
      // against the same repo/PR. Caller marks the execution failed.
      return null;
    }
    const scoped: ScopedQueuedJob = reparsed.data;
    return { ...scoped, retryCount: offer.retryCount, enqueuedAt: Date.now() };
  }
  return {
    kind: "legacy",
    deliveryId: offer.deliveryId,
    repoOwner: offer.repoOwner,
    repoName: offer.repoName,
    entityNumber: offer.entityNumber,
    isPR: offer.isPR,
    eventName: offer.eventName,
    triggerUsername: offer.triggerUsername,
    labels: offer.labels,
    triggerBodyPreview: offer.triggerBodyPreview,
    enqueuedAt: Date.now(),
    retryCount: offer.retryCount,
  };
}

/**
 * Handle a job:accept message from a daemon.
 * Sends the full job:payload with context and installation token.
 */
export interface JobAcceptParams {
  offerId: string;
  daemonId: string;
  deliveryId: string;
  installationToken: string;
  /** GitHub App installation id (App mode only; absent in PAT mode). Forwarded
   * into `job:payload` so the daemon's child logger can emit it for
   * per-installation rate-limit triage (#177). */
  installationId?: number;
  contextJson: Record<string, unknown>;
  /** Optional turn cap. Omitted = no cap (the SDK runs the agent to completion). */
  maxTurns?: number;
  allowedTools: string[];
  envVars: Record<string, string>;
  memory: { id: string; category: string; content: string; pinned: boolean }[];
  /**
   * Pre-loaded review learnings (full owner+repo+global set). Only the
   * review/resolve workflow handlers actually render these into the prompt;
   * for other jobs the daemon just keeps them on the context as a no-op.
   */
  reviewLearnings?: {
    id: string;
    scope: "local" | "global";
    fileGlob: string | null;
    directive: string;
    rationale: string | null;
    sourcePr: number | null;
    sourceThread: string | null;
    sourceAuthor: string | null;
    createdAt?: string | undefined;
  }[];
  /** Resolved per-repo agent knobs ("Gate 2"). Already clamped by
   * `loadRepoPolicy`; forwarded verbatim. Omitted when the repo ships no
   * `.github-app.yaml`, which keeps the pre-Gate-2 payload byte-identical. */
  policy?: AgentPolicy;
  /** Present for scoped jobs, forwarded verbatim into `job:payload` so the
   * daemon's `runScopedJob` router can dispatch on `scoped.jobKind`. */
  scoped?: ScopedJobContext;
}

export function handleJobAccept({
  offerId,
  daemonId,
  deliveryId,
  installationToken,
  installationId,
  contextJson,
  maxTurns,
  allowedTools,
  envVars,
  memory,
  reviewLearnings,
  policy,
  scoped,
}: JobAcceptParams): boolean {
  // Note: the pending offer is already removed by handleAccept in connection-handler.ts
  // before this function is called (C2 fix, prevents timeout/accept race).

  const connections = getConnections();
  const ws = connections.get(daemonId);
  if (ws === undefined) {
    logger.error({ daemonId, offerId }, "Daemon disconnected before payload delivery");
    return false;
  }

  const sent = ws.sendText(
    JSON.stringify({
      type: "job:payload",
      ...createMessageEnvelope(offerId),
      payload: {
        context: contextJson,
        installationToken,
        ...(installationId !== undefined ? { installationId } : {}),
        ...(maxTurns !== undefined ? { maxTurns } : {}),
        allowedTools,
        ...(Object.keys(envVars).length > 0 ? { envVars } : {}),
        ...(memory.length > 0 ? { memory } : {}),
        ...(reviewLearnings !== undefined && reviewLearnings.length > 0 ? { reviewLearnings } : {}),
        ...(policy !== undefined ? { policy } : {}),
        ...(scoped !== undefined ? { scoped } : {}),
      },
    }),
  );
  // Bun returns 0 when the frame is dropped (-1 is backpressure, still queued).
  if (sent === 0) {
    logger.error({ deliveryId, daemonId, offerId }, "Job payload dropped by the socket");
    return false;
  }

  logger.info(
    { deliveryId, daemonId, offerId, jobKind: scoped?.jobKind ?? "non-scoped" },
    "Job payload sent to daemon",
  );
  return true;
}

/**
 * Handle a job:reject message from a daemon.
 * Re-queue the job for another daemon.
 */
export async function handleJobReject(offerId: string, reason: string): Promise<void> {
  const offer = pendingOffers.get(offerId);
  if (offer === undefined) {
    logger.warn({ offerId }, "Reject for unknown/expired offer");
    return;
  }

  clearTimeout(offer.timer);
  pendingOffers.delete(offerId);

  logger.info(
    {
      event: DISPATCHER_LOG_EVENTS.offer_rejected,
      deliveryId: offer.deliveryId,
      daemonId: offer.daemonId,
      offerId,
      offer_latency_ms: Date.now() - offer.offeredAt,
      reason,
    },
    "Job rejected by daemon",
  );

  // Re-queue the execution back to 'queued'
  await requeueExecution(offer.deliveryId);

  // Re-enqueue the job with original metadata (retryCount incremented by requeueJob)
  const job = reconstructJobFromOffer(offer);
  if (job === null) {
    await markExecutionFailed(
      offer.deliveryId,
      "PendingOffer.scoped failed re-validation, refusing legacy fallback dispatch",
    );
    return;
  }
  const requeued = await requeueJob(job);
  if (!requeued) {
    await markJobTerminallyFailed(
      job,
      `All daemons rejected after maximum retries. Last reason: ${reason}`,
    );
  }
}

/**
 * Mark a shared-daemon queue item terminal after exhausting offer retries.
 */
export async function markJobTerminallyFailed(job: QueuedJob, reason: string): Promise<void> {
  if (job.kind === "workflow-run") {
    throw new Error("workflow-run terminalization belongs to the isolated runner");
  }
  await markExecutionFailed(job.deliveryId, reason);
}
