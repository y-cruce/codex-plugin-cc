#!/usr/bin/env node

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { parseArgs, splitRawArgumentString } from "./lib/args.mjs";
import {
    buildPersistentTaskThreadName,
    compactAppServerThread,
    DEFAULT_CONTINUE_PROMPT,
    findLatestTaskThread,
    getCodexAuthStatus,
    getCodexAvailability,
    getSessionRuntimeStatus,
    importExternalAgentSession,
    parseStructuredOutput,
    readOutputSchema,
    runAppServerReview,
    runAppServerTurn
  } from "./lib/codex.mjs";
import { resolveClaudeSessionPath } from "./lib/claude-session-transfer.mjs";
import { runAcpTurn } from "./lib/acp.mjs";
import { acknowledgeNotifications, cancelLiveJob, cancelQueuedLiveMessages, inactiveRoundMessage, liveStatus, requireActiveRound, sendLiveCommand } from "./lib/live-commands.mjs";
import { DEFAULT_QUESTION_REMIND_MS, streamJobEvents } from "./lib/job-events.mjs";
import { DEFAULT_INPUT_TIMEOUT_MS } from "./lib/live-turn-control.mjs";
import { handleObserve } from "./lib/job-observe.mjs";
import { handleTasks } from "./lib/director-tasks.mjs";
import { gcPluginState } from "./lib/state-gc.mjs";
import { askPane, renderPaneReply } from "./lib/pane-channel.mjs";
import { readRoundContext } from "./lib/history-resolver.mjs";
import { readHistory } from "./lib/job-event-store.mjs";
import { ACP_CONTROL_ENV, ObservationClient, finishObservedJob } from "./lib/observation-client.mjs";
import { readStdinIfPiped } from "./lib/fs.mjs";
import { collectReviewContext, ensureGitRepository, resolveReviewTarget } from "./lib/git.mjs";
import { binaryAvailable, terminateProcessTree } from "./lib/process.mjs";
import { loadPromptTemplate, interpolateTemplate } from "./lib/prompts.mjs";
import {
  generateJobId,
  getConfig,
  listJobs,
  setConfig,
  upsertJob,
  writeJobFile
} from "./lib/state.mjs";
import {
  buildSingleJobSnapshot,
  buildStatusSnapshot,
  checkJobLiveness,
  readStoredJob,
  resolveCancelableJob,
  resolveResultJob,
  resolveThreadResultJob,
  sortJobsNewestFirst
} from "./lib/job-control.mjs";
import {
  appendLogLine,
  createJobLogFile,
  createJobProgressUpdater,
  createJobRecord,
  createProgressReporter,
  failTrackedJob,
  nowIso,
  runTrackedJob,
  SESSION_ID_ENV
} from "./lib/tracked-jobs.mjs";
import { resolveWorkspaceRoot } from "./lib/workspace.mjs";
import {
  renderNativeReviewResult,
  renderReviewResult,
  renderRunningJobResult,
  renderStoredJobResult,
  renderCancelReport,
  renderJobStatusReport,
  renderBriefJobStatus,
  renderBriefStatusReport,
  renderSetupReport,
  renderStatusReport,
  renderTaskResult
} from "./lib/render.mjs";

const ROOT_DIR = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const REVIEW_SCHEMA = path.join(ROOT_DIR, "schemas", "review-output.schema.json");
const DEFAULT_STATUS_WAIT_TIMEOUT_MS = 240000;
const DEFAULT_STATUS_POLL_INTERVAL_MS = 2000;
const VALID_REASONING_EFFORTS = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);
const STOP_REVIEW_TASK_MARKER = "Run a stop-gate review of the previous Claude turn.";

function printUsage() {
  console.log(
    [
      "Usage:",
      "  node scripts/codex-companion.mjs setup [--enable-review-gate|--disable-review-gate] [--json]",
      "  node scripts/codex-companion.mjs review [--label <text>] [--wait|--background] [--base <ref>] [--scope <auto|working-tree|branch>] [--sandbox <read-only|workspace-write|danger-full-access>]",
      "  node scripts/codex-companion.mjs adversarial-review [--label <text>] [--wait|--background] [--base <ref>] [--scope <auto|working-tree|branch>] [--sandbox <read-only|workspace-write|danger-full-access>] [focus text]",
      "  node scripts/codex-companion.mjs task [--label <text>] [--background] [--write] [--sandbox <read-only|workspace-write|danger-full-access>] [--network] [--workspace-root <path>] [--thread <id>|--fork-thread <id>|--resume-last|--resume|--fresh] [--allow-other-repo] [--model <model>] [--effort <none|minimal|low|medium|high|xhigh|max|ultra>] [prompt]",
      "  node scripts/codex-companion.mjs compact <job-id>|--thread <thread-id> [--cwd <repo>] [--json]",
      "  node scripts/codex-companion.mjs transfer [--source <claude-jsonl>] [--json]",
      "  node scripts/codex-companion.mjs status [job-id] [--all] [--json]",
      "  node scripts/codex-companion.mjs tasks [--query <name>] [--cwd <repo>] [--all] [--days <n>] [--limit <n>]",
      "  node scripts/codex-companion.mjs gc [--dry-run] [--json]",
      "  node scripts/codex-companion.mjs events [--cwd <repo>] [--session <id>] [--poll-ms <ms>] [--question-remind-ms <ms>] [--exit-idle-ms <ms>]",
      "  node scripts/codex-companion.mjs observe list --cwd <repo> --json",
      "  node scripts/codex-companion.mjs observe threads --cwd <repo> [--finished-after <epoch-ms>] --json",
      "  node scripts/codex-companion.mjs observe replay <job-id> [--after <cursor>] [--limit <n>] --jsonl",
      "  node scripts/codex-companion.mjs observe ack <job-id> --ids <notification-id,...>",
      "  node scripts/codex-companion.mjs observe reported --session <id> --jobs <job-id,...> --cwd <repo>",
      "  node scripts/codex-companion.mjs observe continued --sessions <id,...>",
      "  node scripts/codex-companion.mjs observe view-path <job-id> --cwd <repo>",
      "  node scripts/codex-companion.mjs observe follow <job-id> [--after <cursor>] [--until done] [--verbose] [--quiet] [--max-seconds <n>]",
      "  node scripts/codex-companion.mjs message <job-id> [--interrupt|--queue] [--prompt-file <path>] [text] [--json]",
      "  node scripts/codex-companion.mjs answer <job-id> --request-id <id> --answers-file <path> [--json]",
      "  node scripts/codex-companion.mjs notify-director <message>  (inside an ACP task)",
      '  node scripts/codex-companion.mjs ask-director --question <text> [--options \'["A","B"]\']  (inside an ACP task)',
      "  node scripts/codex-companion.mjs result [job-id] [--thread <thread-id>] [--json]",
      "  node scripts/codex-companion.mjs cancel [job-id] [--queued] [--json]",
      "  node scripts/codex-companion.mjs pane [list|refresh|forget <number|part of a task name|task id>] [--session <id>] [--timeout-ms <ms>] [--json]"
    ].join("\n")
  );
}

function outputResult(value, asJson) {
  if (asJson) {
    console.log(JSON.stringify(value, null, 2));
  } else {
    process.stdout.write(value);
  }
}

function outputCommandResult(payload, rendered, asJson) {
  outputResult(asJson ? payload : rendered, asJson);
}

function normalizeRequestedModel(model) {
  if (model == null) {
    return null;
  }
  const normalized = String(model).trim();
  if (!normalized) {
    return null;
  }
  return normalized;
}

function normalizeReasoningEffort(effort) {
  if (effort == null) {
    return null;
  }
  const normalized = String(effort).trim().toLowerCase();
  if (!normalized) {
    return null;
  }
  if (!VALID_REASONING_EFFORTS.has(normalized)) {
    throw new Error(
      `Unsupported reasoning effort "${effort}". Use one of: none, minimal, low, medium, high, xhigh, max, ultra.`
    );
  }
  return normalized;
}

function normalizeArgv(argv) {
  if (argv.length === 1) {
    const [raw] = argv;
    if (!raw || !raw.trim()) {
      return [];
    }
    return splitRawArgumentString(raw);
  }
  return argv;
}

function parseCommandInput(argv, config = {}) {
  return parseArgs(normalizeArgv(argv), {
    ...config,
    aliasMap: {
      C: "cwd",
      ...(config.aliasMap ?? {})
    }
  });
}

function resolveCommandCwd(options = {}) {
  return options.cwd ? path.resolve(process.cwd(), options.cwd) : process.cwd();
}

function resolveCommandWorkspace(options = {}) {
  return resolveWorkspaceRoot(resolveCommandCwd(options));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function shorten(text, limit = 96) {
  const normalized = String(text ?? "").trim().replace(/\s+/g, " ");
  if (!normalized) {
    return "";
  }
  if (normalized.length <= limit) {
    return normalized;
  }
  return `${normalized.slice(0, limit - 3)}...`;
}

function firstMeaningfulLine(text, fallback) {
  const line = String(text ?? "")
    .split(/\r?\n/)
    .map((value) => value.trim())
    .find(Boolean);
  return line ?? fallback;
}

async function buildSetupReport(cwd, actionsTaken = []) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const nodeStatus = binaryAvailable("node", ["--version"], { cwd });
  const npmStatus = binaryAvailable("npm", ["--version"], { cwd });
  const codexStatus = getCodexAvailability(cwd);
  const authStatus = await getCodexAuthStatus(cwd);
  const config = getConfig(workspaceRoot);

  const nextSteps = [];
  if (!codexStatus.available) {
    nextSteps.push("Install Codex with `npm install -g @openai/codex`.");
  }
  if (codexStatus.available && !authStatus.loggedIn && authStatus.requiresOpenaiAuth) {
    nextSteps.push("Run `!codex login`.");
    nextSteps.push("If browser login is blocked, retry with `!codex login --device-auth` or `!codex login --with-api-key`.");
  }
  if (!config.stopReviewGate) {
    nextSteps.push("Optional: run `/codex:setup --enable-review-gate` to require a fresh review before stop.");
  }

  return {
    ready: nodeStatus.available && codexStatus.available && authStatus.loggedIn,
    node: nodeStatus,
    npm: npmStatus,
    codex: codexStatus,
    auth: authStatus,
    sessionRuntime: getSessionRuntimeStatus(process.env, workspaceRoot),
    reviewGateEnabled: Boolean(config.stopReviewGate),
    actionsTaken,
    nextSteps
  };
}

async function handleSetup(argv) {
  const { options } = parseCommandInput(argv, {
    valueOptions: ["cwd"],
    booleanOptions: ["json", "enable-review-gate", "disable-review-gate"]
  });

  if (options["enable-review-gate"] && options["disable-review-gate"]) {
    throw new Error("Choose either --enable-review-gate or --disable-review-gate.");
  }

  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveCommandWorkspace(options);
  const actionsTaken = [];

  if (options["enable-review-gate"]) {
    setConfig(workspaceRoot, "stopReviewGate", true);
    actionsTaken.push(`Enabled the stop-time review gate for ${workspaceRoot}.`);
  } else if (options["disable-review-gate"]) {
    setConfig(workspaceRoot, "stopReviewGate", false);
    actionsTaken.push(`Disabled the stop-time review gate for ${workspaceRoot}.`);
  }

  const finalReport = await buildSetupReport(cwd, actionsTaken);
  outputResult(options.json ? finalReport : renderSetupReport(finalReport), options.json);
}

function buildAdversarialReviewPrompt(context, focusText) {
  const template = loadPromptTemplate(ROOT_DIR, "adversarial-review");
  return interpolateTemplate(template, {
    REVIEW_KIND: "Adversarial Review",
    TARGET_LABEL: context.target.label,
    USER_FOCUS: focusText || "No extra focus provided.",
    REVIEW_COLLECTION_GUIDANCE: context.collectionGuidance,
    REVIEW_INPUT: context.content
  });
}

function ensureCodexAvailable(cwd) {
  const availability = getCodexAvailability(cwd);
  if (!availability.available) {
    throw new Error("Codex CLI is not installed or is missing required runtime support. Install it with `npm install -g @openai/codex`, then rerun `/codex:setup`.");
  }
  return availability;
}

function buildNativeReviewTarget(target) {
  if (target.mode === "working-tree") {
    return { type: "uncommittedChanges" };
  }

  if (target.mode === "branch") {
    return { type: "baseBranch", branch: target.baseRef };
  }

  return null;
}

function validateNativeReviewRequest(target, focusText) {
  if (focusText.trim()) {
    throw new Error(
      `\`/codex:review\` now maps directly to the built-in reviewer and does not support custom focus text. Retry with \`/codex:adversarial-review ${focusText.trim()}\` for focused review instructions.`
    );
  }

  const nativeTarget = buildNativeReviewTarget(target);
  if (!nativeTarget) {
    throw new Error("This `/codex:review` target is not supported by the built-in reviewer. Retry with `/codex:adversarial-review` for custom targeting.");
  }

  return nativeTarget;
}

function renderStatusPayload(report, asJson) {
  return asJson ? report : renderStatusReport(report);
}

function isActiveJobStatus(status) {
  return status === "queued" || status === "running";
}

function getCurrentClaudeSessionId() {
  return process.env[SESSION_ID_ENV] ?? null;
}

function filterJobsForCurrentClaudeSession(jobs) {
  const sessionId = getCurrentClaudeSessionId();
  if (!sessionId) {
    return jobs;
  }
  return jobs.filter((job) => job.sessionId === sessionId);
}

function findLatestResumableTaskJob(jobs, executor = "codex") {
  return (
    jobs.find(
      (job) =>
        job.jobClass === "task" &&
        (job.executor ?? "codex") === executor &&
        job.threadId &&
        job.status !== "queued" &&
        job.status !== "running"
    ) ?? null
  );
}

async function waitForSingleJobSnapshot(cwd, reference, options = {}) {
  const timeoutMs = Math.max(0, Number(options.timeoutMs) || DEFAULT_STATUS_WAIT_TIMEOUT_MS);
  const pollIntervalMs = Math.max(100, Number(options.pollIntervalMs) || DEFAULT_STATUS_POLL_INTERVAL_MS);
  const deadline = Date.now() + timeoutMs;
  const brokerFailures = new Map();
  let snapshot = buildSingleJobSnapshot(cwd, reference);

  while (isActiveJobStatus(snapshot.job.status) && Date.now() < deadline) {
    snapshot.job.live = await liveStatus(snapshot.workspaceRoot, snapshot.job);
    snapshot.job = checkJobLiveness(snapshot.workspaceRoot, snapshot.job, snapshot.job.live, brokerFailures);
    if (!isActiveJobStatus(snapshot.job.status)) break;
    if (snapshot.job.live?.questions?.length) return { ...snapshot, waitingForAnswer: true, waitTimedOut: false, timeoutMs };
    if (snapshot.job.live?.notifications?.length) {
      await acknowledgeNotifications(snapshot.workspaceRoot, snapshot.job, snapshot.job.live.notifications.map((notification) => notification.id));
      return { ...snapshot, hasNotifications: true, waitTimedOut: false, timeoutMs };
    }
    await sleep(Math.min(pollIntervalMs, Math.max(0, deadline - Date.now())));
    snapshot = buildSingleJobSnapshot(cwd, reference);
  }

  return {
    ...snapshot,
    waitTimedOut: isActiveJobStatus(snapshot.job.status),
    timeoutMs
  };
}

async function resolveLatestTrackedTaskThread(cwd, options = {}) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const sessionId = getCurrentClaudeSessionId();
  const jobs = sortJobsNewestFirst(listJobs(workspaceRoot)).filter((job) => job.id !== options.excludeJobId);
  const visibleJobs = filterJobsForCurrentClaudeSession(jobs);
  const activeTask = visibleJobs.find((job) => job.jobClass === "task" && (job.status === "queued" || job.status === "running"));
  if (activeTask) {
    throw new Error(`Task ${activeTask.id} is still running. Use /codex:status before continuing it.`);
  }

  const executor = options.executor ?? "codex";
  const trackedTask = findLatestResumableTaskJob(visibleJobs, executor);
  if (trackedTask) {
    return { id: trackedTask.threadId };
  }

  if (sessionId) {
    return null;
  }

  return executor === "codex" ? findLatestTaskThread(workspaceRoot, options.availability) : null;
}

function requireTrackedThreadForWorkspace(workspaceRoot, threadId, executor = "codex") {
  if (listJobs(workspaceRoot).some((job) => (job.executorSessionId === threadId || job.threadId === threadId) && (job.executor ?? "codex") === executor)) {
    return;
  }

  throw new Error(
    `Thread ${threadId} is not tracked for this repository; its local history may have been pruned. Pass --allow-other-repo to resume it using the executor's session history.`
  );
}

function ensureThreadIdle(workspaceRoot, threadId, action = "forking") {
  const brokerFailures = new Map();
  for (const candidate of sortJobsNewestFirst(listJobs(workspaceRoot))) {
    if (!isActiveJobStatus(candidate.status)) continue;
    const stored = readStoredJob(workspaceRoot, candidate.id) ?? candidate;
    const target = stored.executorSessionId ?? stored.threadId ?? stored.request?.resumeThreadId ?? null;
    if (target !== threadId) continue;
    const checked = checkJobLiveness(workspaceRoot, stored, null, brokerFailures);
    if (isActiveJobStatus(checked.status)) {
      throw new Error(
        `Thread ${threadId} is still ${checked.status} (${checked.id}); wait for it to finish or cancel it before ${action}.`
      );
    }
  }
}

function normalizeWorkspaceRoots(cwd, values) {
  if (!Array.isArray(values) || values.length === 0) {
    return [];
  }
  const roots = [];
  for (const raw of values) {
    const trimmed = String(raw ?? "").trim();
    if (!trimmed) {
      throw new Error("--workspace-root must not be empty.");
    }
    const resolved = path.resolve(cwd, trimmed);
    if (!roots.includes(resolved)) {
      roots.push(resolved);
    }
  }
  return roots;
}

function executorPreset(value) {
  if (value == null) return null;
  if (!["codex", "acp", "qoder", "dsh", "antigravity", "agy", "cca", "freehand"].includes(value)) throw new Error(`Unknown executor: ${value}`);
  return value === "agy" ? "antigravity" : value;
}

function trackedPreset(job, request) {
  if ((job.executor ?? "codex") === "codex") return "codex";
  if (request.executorPreset) return executorPreset(request.executorPreset);
  const command = request.executorCommand ?? "";
  if (/^(?:agy(?:_acp_server(?:\.par)?)?|antigravity(?:-acp)?)$/.test(path.basename(command)) ||
      command.includes("/agy-acp/acp-proxy.mjs")) return "antigravity";
  if (/^dsh(?:-acp)?$/.test(path.basename(command))) return "dsh";
  if (/^qoder(?:cli)?$/.test(path.basename(command))) return "qoder";
  if (/^freehand(?:-acp)?(?:\.(?:sh|mjs|js|exe|cmd))?$/i.test(path.basename(command))) return "freehand";
  return null;
}

export function resolveTaskExecutor(workspaceRoot, threadId, options) {
  const preset = executorPreset(options["executor-preset"]);
  const threadJobs = threadId
    ? sortJobsNewestFirst(listJobs(workspaceRoot)).filter((job) => (job.executorSessionId ?? job.threadId) === threadId)
    : [];
  const match = threadJobs[0] ?? null;
  if (!match) return { preset, executor: options.executor ?? (preset ? (preset === "codex" ? "codex" : "acp")
    : process.env.CODEX_COMPANION_EXECUTOR ?? "codex"), previous: null, sourceJob: null, inherited: null };

  const storedJobs = threadJobs.map((entry) => readStoredJob(workspaceRoot, entry.id) ?? entry);
  const job = storedJobs[0];
  const executor = job.executor ?? "codex";
  const previous = job.request ?? {};
  const pick = (getter) => {
    for (const item of storedJobs) {
      const value = getter(item);
      if (value != null && value !== "") return value;
    }
    return null;
  };
  const inherited = {
    model: pick((item) => item.request?.model),
    effort: pick((item) => item.request?.effort),
    executorMode: pick((item) => item.request?.executorMode ?? item.executorMode),
    executorModel: pick((item) => item.request?.executorModel ?? item.executorModel),
    executorEffort: pick((item) => item.executorEffort ?? item.request?.executorEffort),
    confirmedExecutorEffort: pick((item) => item.executorEffort),
    executorPermissions: pick((item) => item.request?.executorPermissions)
  };
  const original = trackedPreset(job, previous);
  const requested = options.executor ?? (preset ? (preset === "codex" ? "codex" : "acp") : null);
  if ((original && preset && preset !== original) || (requested && requested !== executor)) {
    throw new Error(`Thread ${threadId} belongs to executor "${original ?? `${executor} (unknown preset)`}"; cannot continue with "${preset ?? options.executor}". Omit executor to reuse the original.`);
  }
  return { preset: original ?? preset, executor, previous, sourceJob: job, inherited };
}

async function executeReviewRun(request) {
  ensureCodexAvailable(request.cwd);
  ensureGitRepository(request.cwd);

  const target = resolveReviewTarget(request.cwd, {
    base: request.base,
    scope: request.scope
  });
  const focusText = request.focusText?.trim() ?? "";
  const reviewName = request.reviewName ?? "Review";
  if (reviewName === "Review") {
    const reviewTarget = validateNativeReviewRequest(target, focusText);
    const result = await runAppServerReview(request.cwd, {
      target: reviewTarget,
      model: request.model,
      sandbox: request.sandbox,
      onProgress: request.onProgress
    });
    const payload = {
      review: reviewName,
      target,
      threadId: result.threadId,
      sourceThreadId: result.sourceThreadId,
      codex: {
        status: result.status,
        stderr: result.stderr,
        stdout: result.reviewText,
        reasoning: result.reasoningSummary
      }
    };
    const rendered = renderNativeReviewResult(
      {
        status: result.status,
        stdout: result.reviewText,
        stderr: result.stderr
      },
      { reviewLabel: reviewName, targetLabel: target.label, reasoningSummary: result.reasoningSummary }
    );

    return {
      exitStatus: result.status,
      threadId: result.threadId,
      turnId: result.turnId,
      payload,
      rendered,
      summary: firstMeaningfulLine(result.reviewText, `${reviewName} completed.`),
      jobTitle: `Codex ${reviewName}`,
      jobClass: "review",
      targetLabel: target.label
    };
  }

  const context = collectReviewContext(request.cwd, target);
  const prompt = buildAdversarialReviewPrompt(context, focusText);
  const result = await runAppServerTurn(context.repoRoot, {
    prompt,
    model: request.model,
    sandbox: request.sandbox ?? "read-only",
    ephemeral: false,
    outputSchema: readOutputSchema(REVIEW_SCHEMA),
    onProgress: request.onProgress
  });
  const parsed = parseStructuredOutput(result.finalMessage, {
    status: result.status,
    failureMessage: result.error?.message ?? result.stderr
  });
  const payload = {
    review: reviewName,
    target,
    threadId: result.threadId,
    context: {
      repoRoot: context.repoRoot,
      branch: context.branch,
      summary: context.summary
    },
    codex: {
      status: result.status,
      stderr: result.stderr,
      stdout: result.finalMessage,
      reasoning: result.reasoningSummary
    },
    result: parsed.parsed,
    rawOutput: parsed.rawOutput,
    parseError: parsed.parseError,
    reasoningSummary: result.reasoningSummary
  };

  return {
    exitStatus: result.status,
    executor: result.executor,
    sessionId: result.sessionId,
    threadId: result.threadId,
    turnId: result.turnId,
    terminal: result.terminal,
    payload,
    rendered: renderReviewResult(parsed, {
      reviewLabel: reviewName,
      targetLabel: context.target.label,
      reasoningSummary: result.reasoningSummary
    }),
    summary: parsed.parsed?.summary ?? parsed.parseError ?? firstMeaningfulLine(result.finalMessage, `${reviewName} finished.`),
    jobTitle: `Codex ${reviewName}`,
    jobClass: "review",
    targetLabel: context.target.label
  };
}


function taskExecution(request, result) {
  const taskMetadata = buildTaskRunMetadata({
    prompt: request.prompt,
    resumeLast: Boolean(request.resumeLast || request.resumeThreadId),
    executor: request.executor
  });
  const rawOutput = typeof result.finalMessage === "string" ? result.finalMessage : "";
  const failureMessage = result.error?.message ?? result.stderr ?? "";
  const rendered = renderTaskResult(
    {
      rawOutput,
      failureMessage,
      reasoningSummary: result.reasoningSummary
    },
    {
      title: taskMetadata.title,
      jobId: request.jobId ?? null,
      write: Boolean(request.write)
    }
  );
  const payload = {
    status: result.status,
    executor: result.executor,
    threadId: result.threadId,
    executorSessionId: result.sessionId,
    rawOutput,
    finalContent: result.finalContent ?? [],
    touchedFiles: result.touchedFiles,
    interruptedTurns: result.interruptedTurns,
    error: result.error ?? null,
    reasoningSummary: result.reasoningSummary
  };

  return {
    exitStatus: result.status,
    executor: result.executor,
    sessionId: result.sessionId,
    threadId: result.threadId,
    turnId: result.turnId,
    terminal: result.terminal,
    payload,
    rendered,
    summary: firstMeaningfulLine(rawOutput, firstMeaningfulLine(failureMessage, `${taskMetadata.title} finished.`)),
    jobTitle: taskMetadata.title,
    jobClass: "task",
    write: Boolean(request.write),
    ...(result.afterCompletion ? { afterCompletion: result.afterCompletion } : {})
  };
}

async function executeTaskRun(request) {
  const workspaceRoot = resolveWorkspaceRoot(request.cwd);
  const availability = request.executor === "codex" ? ensureCodexAvailable(request.cwd) : undefined;
  const workspaceAvailability = request.cwd === workspaceRoot ? availability : undefined;
  if (request.forkThreadId || (request.resumeThreadId && !request.allowOtherRepo)) {
    requireTrackedThreadForWorkspace(workspaceRoot, request.forkThreadId || request.resumeThreadId, request.executor);
  }

  const taskMetadata = buildTaskRunMetadata({
    prompt: request.prompt,
    resumeLast: Boolean(request.resumeLast || request.resumeThreadId),
    executor: request.executor
  });

  let resumeThreadId = request.resumeThreadId ?? null;
  const forkThreadId = request.forkThreadId ?? null;
  if (request.resumeLast) {
    const latestThread = await resolveLatestTrackedTaskThread(workspaceRoot, {
      excludeJobId: request.jobId,
      executor: request.executor,
      availability: workspaceAvailability
    });
    if (!latestThread) {
      throw new Error("No previous Codex task thread was found for this repository.");
    }
    resumeThreadId = latestThread.id;
  }

  if (!request.prompt && !resumeThreadId) {
    throw new Error("Provide a prompt, a prompt file, piped stdin, or use --resume-last.");
  }

  const queuedRoundOptions = request.executor === "acp" ? {
    createQueuedRound: ({ input, sourceJobId, sessionId, controlEndpoint, recordId }) => {
      const prompt = input.map((item) => item.text).join("\n");
      const metadata = buildTaskRunMetadata({ prompt, resumeLast: true, executor: "acp" });
      const label = readStoredJob(workspaceRoot, sourceJobId)?.label;
      const queuedJob = { ...buildTaskJob(workspaceRoot, metadata, request.write, request.sandbox, request.network, label, "acp"),
        ...(request.executorMode ? { executorMode: request.executorMode } : {}),
        ...(request.executorModel ? { executorModel: request.executorModel } : {}) };
      const queuedRequest = buildTaskRequest({ ...request, prompt, resumeLast: false, resumeThreadId: sessionId, forkThreadId: null, jobId: queuedJob.id });
      const logFile = createJobLogFile(workspaceRoot, queuedJob.id, queuedJob.title);
      appendLogLine(logFile, `Queued behind ${sourceJobId}.`);
      const queuedRecord = { ...queuedJob, status: "queued", phase: "queued", queuedRound: true, pid: process.pid, logFile, recordId,
        request: queuedRequest, executorSessionId: sessionId, controlEndpoint };
      writeJobFile(workspaceRoot, queuedJob.id, queuedRecord);
      upsertJob(workspaceRoot, queuedRecord);
      return { job: queuedRecord, request: queuedRequest };
    },
    runQueuedRound: async (round, runner) => {
      const activeJob = { ...round.job, queuedRound: false };
      const { logFile, progress } = createTrackedProgress(activeJob, { logFile: round.job.logFile });
      return runTrackedJob(activeJob, async () => taskExecution(round.request, await runner(progress)), { logFile });
    },
    cancelQueuedRound: ({ job }) => {
      const existing = readStoredJob(workspaceRoot, job.id) ?? {};
      const completedAt = nowIso();
      appendLogLine(existing.logFile ?? job.logFile, "Cancelled queued message.");
      writeJobFile(workspaceRoot, job.id, { ...existing, ...job, status: "cancelled", phase: "cancelled",
        queuedRound: false, pid: null, completedAt, cancelledAt: completedAt, errorMessage: "Cancelled by user." });
      upsertJob(workspaceRoot, { id: job.id, status: "cancelled", phase: "cancelled", pid: null,
        errorMessage: "Cancelled by user.", completedAt });
    },
    failQueuedRound: async (round, error, bindQueuedRound) => {
      try {
        await runTrackedJob(round.job, async () => {
          await bindQueuedRound();
          throw error;
        }, { logFile: round.job.logFile });
      } catch {}
    }
  } : {};
  const result = await (request.executor === "acp" ? runAcpTurn : runAppServerTurn)(workspaceRoot, {
    availability: workspaceAvailability,
    resumeThreadId,
    forkThreadId,
    prompt: request.prompt,
    defaultPrompt: resumeThreadId ? DEFAULT_CONTINUE_PROMPT : "",
    model: request.model,
    effort: request.effort,
    sandbox: request.sandbox ?? (request.write ? "workspace-write" : "read-only"),
    network: Boolean(request.network),
    workspaceRoots: request.workspaceRoots,
    onProgress: request.onProgress,
    persistThread: true,
    threadName: resumeThreadId ? null : buildPersistentTaskThreadName(
      (forkThreadId ? request.label : null) || request.prompt || DEFAULT_CONTINUE_PROMPT
    ),
    resumeSessionId: resumeThreadId,
    forkSessionId: forkThreadId,
    command: request.executorCommand,
    args: request.executorArgs,
    modeId: request.executorMode,
    permissionPolicy: request.executorPermissions,
    modelId: request.executorModel,
    effortId: request.executorEffort,
    title: taskMetadata.title,
    ...queuedRoundOptions
  });

  return taskExecution(request, result);
}

function buildReviewJobMetadata(reviewName, target) {
  return {
    kind: reviewName === "Adversarial Review" ? "adversarial-review" : "review",
    title: reviewName === "Review" ? "Codex Review" : `Codex ${reviewName}`,
    summary: `${reviewName} ${target.label}`
  };
}

function buildTaskRunMetadata({ prompt, resumeLast = false, executor = "codex" }) {
  if (!resumeLast && String(prompt ?? "").includes(STOP_REVIEW_TASK_MARKER)) {
    return {
      title: "Codex Stop Gate Review",
      summary: "Stop-gate review of previous Claude turn"
    };
  }

  const label = executor === "acp" ? "ACP" : "Codex";
  const title = resumeLast ? `${label} Resume` : `${label} Task`;
  const fallbackSummary = resumeLast ? DEFAULT_CONTINUE_PROMPT : "Task";
  return {
    title,
    summary: shorten(prompt || fallbackSummary)
  };
}

function renderQueuedTaskLaunch(payload) {
  return `${payload.title} started in the background as ${payload.jobId}${payload.label ? ` [${payload.label.replace(/[\r\n]+/g, " ")}]` : ""}. Check /codex:status ${payload.jobId} for progress.\n`;
}

function getJobKindLabel(kind, jobClass) {
  if (kind === "adversarial-review") {
    return "adversarial-review";
  }
  return jobClass === "review" ? "review" : "rescue";
}

function createCompanionJob({ prefix, kind, title, workspaceRoot, jobClass, summary, write = false, label }) {
  if (label != null) {
    label = String(label).trim();
    if (!label) throw new Error("--label must not be empty.");
    label = label.slice(0, 80);
  }
  return createJobRecord({
    id: generateJobId(prefix),
    kind,
    kindLabel: getJobKindLabel(kind, jobClass),
    title,
    workspaceRoot,
    jobClass,
    summary,
    write,
    ...(label != null ? { label } : {})
  });
}

function createTrackedProgress(job, options = {}) {
  const logFile = options.logFile ?? createJobLogFile(job.workspaceRoot, job.id, job.title);
  return {
    logFile,
    progress: Object.assign(createProgressReporter({
      stderr: Boolean(options.stderr),
      logFile,
      onEvent: createJobProgressUpdater(job.workspaceRoot, job.id)
    }), { jobId: job.id })
  };
}

function buildTaskJob(workspaceRoot, taskMetadata, write, sandbox, network, label, executor = "codex") {
  return { ...createCompanionJob({
    prefix: "task",
    kind: "task",
    title: taskMetadata.title,
    workspaceRoot,
    jobClass: "task",
    summary: taskMetadata.summary,
    write,
    label
  }), executor, sandbox, network };
}

function buildTaskRequest({ cwd, model, effort, prompt, write, sandbox, network, workspaceRoots, resumeLast, resumeThreadId, forkThreadId,
  allowOtherRepo, jobId, label, executor, executorPreset, executorCommand, executorArgs, executorMode, executorModel,
  executorEffort, executorPermissions }) {
  return {
    cwd,
    model,
    effort,
    prompt,
    write,
    sandbox,
    network,
    ...(workspaceRoots?.length ? { workspaceRoots } : {}),
    resumeLast,
    resumeThreadId,
    ...(forkThreadId ? { forkThreadId } : {}),
    allowOtherRepo,
    jobId,
    ...(label ? { label } : {}),
    executor,
    executorPreset,
    executorCommand,
    executorArgs,
    executorMode,
    executorPermissions,
    executorModel,
    executorEffort
  };
}

function renderTransferResult(payload) {
  const lines = [
    "Transferred the Claude session into a Codex thread with visible turn history.",
    `Codex session ID: ${payload.threadId}`,
    `Resume in Codex: ${payload.resumeCommand}`
  ];
  return `${lines.join("\n")}\n`;
}

async function executeTransfer(cwd, options = {}) {
  const sourcePath = resolveClaudeSessionPath(cwd, {
    source: options.source
  });
  const result = await importExternalAgentSession(cwd, { sourcePath });
  const payload = {
    threadId: result.threadId,
    resumeCommand: `codex resume ${result.threadId}`,
    sourcePath,
    sessionId: path.basename(sourcePath, ".jsonl")
  };

  return {
    payload,
    rendered: renderTransferResult(payload)
  };
}

function readTaskPrompt(cwd, options, positionals) {
  if (options["prompt-file"]) {
    return fs.readFileSync(path.resolve(cwd, options["prompt-file"]), "utf8");
  }

  const positionalPrompt = positionals.join(" ");
  return positionalPrompt || readStdinIfPiped();
}

function requireTaskRequest(prompt, resumeLast) {
  if (!prompt && !resumeLast) {
    throw new Error("Provide a prompt, a prompt file, piped stdin, or use --resume-last.");
  }
}

async function runForegroundCommand(job, runner, options = {}) {
  const { logFile, progress } = createTrackedProgress(job, {
    logFile: options.logFile,
    stderr: !options.json
  });
  const execution = await runTrackedJob(job, () => runner(progress), { logFile });
  outputResult(options.json ? execution.payload : execution.rendered, options.json);
  if (execution.exitStatus !== 0) {
    process.exitCode = execution.exitStatus;
  }
  return execution;
}

async function spawnDetachedTaskWorker(cwd, jobId) {
  const scriptPath = path.join(ROOT_DIR, "scripts", "codex-companion.mjs");
  const child = spawn(process.execPath, [scriptPath, "task-worker", "--cwd", cwd, "--job-id", jobId], {
    cwd,
    env: process.env,
    detached: true,
    stdio: "ignore",
    windowsHide: true
  });
  await new Promise((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", reject);
  });
  child.unref();
  return child;
}

export async function enqueueBackgroundTask(cwd, job, request) {
  const { logFile } = createTrackedProgress(job);
  appendLogLine(logFile, "Queued for background execution.");

  const queuedRecord = {
    ...job,
    status: "queued",
    phase: "queued",
    pid: process.pid,
    logFile,
    request
  };
  let child;
  try {
    // Publish the dispatch owner's record before starting a detached worker.
    upsertJob(job.workspaceRoot, queuedRecord);
    writeJobFile(job.workspaceRoot, job.id, queuedRecord);
    child = await spawnDetachedTaskWorker(cwd, job.id);
    queuedRecord.pid = child.pid;
    writeJobFile(job.workspaceRoot, job.id, queuedRecord);
    upsertJob(job.workspaceRoot, queuedRecord);
  } catch (error) {
    try { if (child) terminateProcessTree(child.pid); } catch {}
    try { failTrackedJob(queuedRecord, error); } catch {}
    throw error;
  }

  return {
    payload: {
      jobId: job.id,
      status: "queued",
      ...(job.label ? { label: job.label } : {}),
      title: job.title,
      summary: job.summary,
      logFile
    },
    logFile
  };
}

async function handleReviewCommand(argv, config) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["base", "scope", "model", "cwd", "label", "sandbox"],
    booleanOptions: ["json", "background", "wait"],
    aliasMap: {
      m: "model"
    }
  });

  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveCommandWorkspace(options);
  const focusText = positionals.join(" ").trim();
  const sandbox = options.sandbox ?? "read-only";
  if (!["read-only", "workspace-write", "danger-full-access"].includes(sandbox)) {
    throw new Error("--sandbox must be read-only, workspace-write, or danger-full-access.");
  }
  const target = resolveReviewTarget(cwd, {
    base: options.base,
    scope: options.scope
  });

  config.validateRequest?.(target, focusText);
  const metadata = buildReviewJobMetadata(config.reviewName, target);
  const job = createCompanionJob({
    prefix: "review",
    kind: metadata.kind,
    title: metadata.title,
    workspaceRoot,
    jobClass: "review",
    summary: metadata.summary,
    label: options.label
  });
  job.request = {
    prompt: [`Target: ${target.label}`, focusText].filter(Boolean).join("\n\n")
  };
  await runForegroundCommand(
    job,
    (progress) =>
      executeReviewRun({
        cwd,
        base: options.base,
        scope: options.scope,
        model: options.model,
        sandbox,
        focusText,
        reviewName: config.reviewName,
        onProgress: progress
      }),
    { json: options.json }
  );
}

async function handleReview(argv) {
  return handleReviewCommand(argv, {
    reviewName: "Review",
    validateRequest: validateNativeReviewRequest
  });
}

export async function handleTask(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["model", "effort", "cwd", "prompt-file", "thread", "fork-thread", "sandbox", "label", "executor", "executor-preset", "executor-command", "executor-args", "executor-mode", "executor-model", "executor-effort", "executor-permissions"],
    multiValueOptions: ["workspace-root"],
    booleanOptions: ["json", "write", "network", "resume-last", "resume", "fresh", "background", "allow-other-repo"],
    aliasMap: {
      m: "model"
    }
  });

  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveCommandWorkspace(options);
  const requestedModel = normalizeRequestedModel(options.model);
  const requestedEffort = normalizeReasoningEffort(options.effort);
  const prompt = readTaskPrompt(cwd, options, positionals);
  const resumeThreadId = options.thread == null ? null : String(options.thread).trim();
  const forkThreadId = options["fork-thread"] == null ? null : String(options["fork-thread"]).trim();
  const resumeLast = Boolean(options["resume-last"] || options.resume);
  const allowOtherRepo = Boolean(options["allow-other-repo"]);
  const fresh = Boolean(options.fresh);
  if (options.thread != null && (!resumeThreadId || resumeThreadId.startsWith("-"))) {
    throw new Error("Provide a thread id with --thread.");
  }
  if (options["fork-thread"] != null && (!forkThreadId || forkThreadId.startsWith("-"))) {
    throw new Error("Provide a thread id with --fork-thread.");
  }
  if (resumeLast && fresh && !resumeThreadId && !forkThreadId) {
    throw new Error("Choose either --resume/--resume-last or --fresh.");
  }
  if ([Boolean(resumeThreadId), Boolean(forkThreadId), resumeLast, fresh].filter(Boolean).length > 1) {
    throw new Error("Choose only one of --thread, --fork-thread, --resume/--resume-last, or --fresh.");
  }
  if (forkThreadId && allowOtherRepo) {
    throw new Error("--allow-other-repo cannot be used with --fork-thread.");
  }

  const sourceThreadId = resumeThreadId || forkThreadId;
  const { executor, preset, previous, sourceJob, inherited } = resolveTaskExecutor(workspaceRoot, sourceThreadId, options);
  if (!["codex", "acp"].includes(executor)) throw new Error("--executor must be codex or acp.");
  let executorCommand = null;
  let executorArgs = [];
  let executorMode = null;
  let executorModel = null;
  let executorEffort = null;
  let executorPermissions = null;
  if (executor === "acp") {
    executorCommand = previous ? previous.executorCommand : options["executor-command"] ?? process.env.CODEX_COMPANION_ACP_COMMAND ?? null;
    const executorArgsText = options["executor-args"] ?? (previous ? JSON.stringify(previous.executorArgs ?? [])
      : process.env.CODEX_COMPANION_ACP_ARGS ?? "[]");
    try { executorArgs = JSON.parse(executorArgsText); }
    catch { throw new Error("--executor-args must be a JSON array of strings."); }
    if (!Array.isArray(executorArgs) || executorArgs.some((value) => typeof value !== "string")) {
      throw new Error("--executor-args must be a JSON array of strings.");
    }
    if (previous && ((options["executor-command"] && options["executor-command"] !== executorCommand) ||
        JSON.stringify(executorArgs) !== JSON.stringify(previous.executorArgs ?? []))) {
      throw new Error(`Thread ${sourceThreadId} must be ${forkThreadId ? "forked" : "continued"} with its original ACP command and arguments.`);
    }
    executorMode = options["executor-mode"] ?? (previous ? inherited?.executorMode ?? previous.executorMode : process.env.CODEX_COMPANION_ACP_MODE) ?? null;
    executorModel = options["executor-model"] ?? (forkThreadId
      ? requestedModel ?? (previous ? inherited?.executorModel : process.env.CODEX_COMPANION_ACP_MODEL)
      : previous ? requestedModel : process.env.CODEX_COMPANION_ACP_MODEL) ?? null;
    executorEffort = options["executor-effort"] ?? (forkThreadId
      ? requestedEffort ?? (previous ? inherited?.executorEffort : process.env.CODEX_COMPANION_ACP_EFFORT)
      : previous ? (preset === "cca" ? inherited?.confirmedExecutorEffort : null) : process.env.CODEX_COMPANION_ACP_EFFORT) ?? null;
    executorPermissions = options["executor-permissions"] ?? (previous ? inherited?.executorPermissions ?? previous.executorPermissions : process.env.CODEX_COMPANION_ACP_PERMISSIONS) ?? null;
    if (executorPermissions !== null && !["ask", "allow-once"].includes(executorPermissions)) {
      throw new Error("--executor-permissions must be ask or allow-once.");
    }
    if (!executorCommand) throw new Error("ACP execution requires --executor-command or CODEX_COMPANION_ACP_COMMAND.");
  }

  const workspaceRoots = normalizeWorkspaceRoots(cwd, options["workspace-root"]);
  if (workspaceRoots.length > 0 && executor !== "codex") {
    throw new Error("--workspace-root is only supported for Codex tasks.");
  }

  const model = executor === "codex" ? (requestedModel ?? (forkThreadId ? inherited?.model ?? null : null)) : requestedModel;
  const effort = executor === "codex" ? (requestedEffort ?? (forkThreadId ? inherited?.effort ?? null : null)) : requestedEffort;
  const sandbox = options.sandbox ?? (options.write ? "workspace-write" : (forkThreadId && previous?.sandbox ? previous.sandbox : "read-only"));
  if (!["read-only", "workspace-write", "danger-full-access"].includes(sandbox)) {
    throw new Error("--sandbox must be read-only, workspace-write, or danger-full-access.");
  }
  const write = sandbox !== "read-only";
  const network = options.network ? true : Boolean(forkThreadId && !options.sandbox && !options.write && previous?.network);
  if (forkThreadId) {
    requireTaskRequest(prompt, false);
    requireTrackedThreadForWorkspace(workspaceRoot, forkThreadId, executor);
    ensureThreadIdle(workspaceRoot, forkThreadId, "forking");
  }
  const taskMetadata = buildTaskRunMetadata({
    prompt,
    resumeLast: Boolean(resumeLast || resumeThreadId),
    executor
  });

  const forkedFrom = forkThreadId ? { threadId: forkThreadId, jobId: sourceJob?.id ?? null } : null;
  const baseJob = buildTaskJob(workspaceRoot, taskMetadata, write, sandbox, network, options.label, executor);
  const job = {
    ...baseJob,
    ...(executorMode ? { executorMode } : {}),
    ...(executorModel ? { executorModel } : {}),
    ...(forkedFrom ? { forkedFrom } : {})
  };
  const request = buildTaskRequest({
    cwd,
    model,
    effort,
    prompt,
    write,
    sandbox,
    network,
    workspaceRoots,
    resumeLast,
    resumeThreadId,
    forkThreadId,
    allowOtherRepo,
    jobId: job.id,
    label: baseJob.label ?? null,
    executor,
    executorPreset: preset,
    executorCommand,
    executorArgs,
    executorMode,
    executorModel,
    executorEffort,
    executorPermissions
  });
  job.request = request;

  if (options.background) {
    if (executor === "codex") ensureCodexAvailable(cwd);
    requireTaskRequest(prompt, Boolean(resumeLast || resumeThreadId));
    if (resumeThreadId && !allowOtherRepo) {
      requireTrackedThreadForWorkspace(workspaceRoot, resumeThreadId, executor);
    }

    const { payload } = await enqueueBackgroundTask(cwd, job, request);
    outputCommandResult(payload, renderQueuedTaskLaunch(payload), options.json);
    return;
  }

  await runForegroundCommand(
    job,
    (progress) =>
      executeTaskRun({
        ...request,
        onProgress: progress
      }),
    { json: options.json }
  );
}

export async function handleCompact(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["cwd", "thread"],
    booleanOptions: ["json"],
    rejectUnknownOptions: true,
    optionContext: "compact"
  });

  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveCommandWorkspace(options);
  const reference = positionals[0] ?? "";
  const requestedThreadId = options.thread == null ? "" : String(options.thread).trim();
  if (options.thread != null && (!requestedThreadId || requestedThreadId.startsWith("-"))) {
    throw new Error("Provide a thread id with --thread.");
  }
  if (reference && requestedThreadId) {
    throw new Error("Choose either a job id or --thread, not both.");
  }
  if (!reference && !requestedThreadId) {
    throw new Error("Provide a job id or --thread <thread-id>.");
  }
  if (positionals.length > 1) {
    throw new Error("Unexpected extra arguments for compact.");
  }

  let job = null;
  let threadId = requestedThreadId;
  if (reference) {
    ({ job } = buildSingleJobSnapshot(cwd, reference));
    const executor = job.executor ?? job.request?.executor ?? "codex";
    if (executor !== "codex") {
      throw new Error("Context compaction is only supported for Codex threads.");
    }
    threadId = job.executorSessionId ?? job.threadId ?? "";
    if (!threadId) {
      throw new Error(`Job ${job.id} does not have a Codex thread ID.`);
    }
  } else {
    const tracked = sortJobsNewestFirst(listJobs(workspaceRoot))
      .find((item) => (item.executorSessionId ?? item.threadId) === threadId);
    if (tracked && (tracked.executor ?? tracked.request?.executor ?? "codex") !== "codex") {
      throw new Error("Context compaction is only supported for Codex threads.");
    }
  }

  ensureThreadIdle(workspaceRoot, threadId, "compacting");
  const result = await compactAppServerThread(workspaceRoot, { threadId });
  const payload = {
    jobId: job?.id ?? null,
    threadId: result.threadId,
    turnId: result.turnId ?? null,
    compacted: true
  };
  const rendered = `Compacted Codex thread ${payload.threadId}${job ? ` (job ${job.id})` : ""}.\n`;
  outputCommandResult(payload, rendered, options.json);
}

async function handleTransfer(argv) {
  const { options } = parseCommandInput(argv, {
    valueOptions: ["cwd", "source"],
    booleanOptions: ["json"]
  });

  const cwd = resolveCommandCwd(options);
  const { payload, rendered } = await executeTransfer(cwd, {
    source: options.source
  });
  outputCommandResult(payload, rendered, options.json);
}

async function handleNotifyDirector(argv) {
  const endpoint = process.env[ACP_CONTROL_ENV];
  if (!endpoint) throw new Error("notify-director is available inside an ACP task.");
  const client = await ObservationClient.connect(process.cwd(), { endpoint });
  try {
    await client.request("executor/notify-director", { message: argv.join(" ") });
    console.log("Accepted for the director.");
  } finally { client.close(); }
}

async function handleAskDirector(argv) {
  const { options } = parseCommandInput(argv, { valueOptions: ["question", "options"], rejectUnknownOptions: true });
  const endpoint = process.env[ACP_CONTROL_ENV];
  if (!endpoint) throw new Error("ask-director is available inside an ACP task.");
  const choices = JSON.parse(options.options ?? "[]");
  const client = await ObservationClient.connect(process.cwd(), { endpoint, brokerTimeoutMs: DEFAULT_INPUT_TIMEOUT_MS + 10000 });
  try {
    const result = await client.request("executor/ask-director", { question: options.question, options: choices });
    console.log(result.answer);
  } finally { client.close(); }
}

async function handleTaskWorker(argv) {
  const { options } = parseCommandInput(argv, {
    valueOptions: ["cwd", "job-id"]
  });

  if (!options["job-id"]) {
    throw new Error("Missing required --job-id for task-worker.");
  }

  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveCommandWorkspace(options);
  // The detached process can run before its parent has published both records.
  // Wait for the matching PID in the index as well, so queued cannot overwrite running.
  let storedJob;
  const launchDeadline = Date.now() + 10000;
  do {
    try { storedJob = readStoredJob(workspaceRoot, options["job-id"]); }
    catch (error) { if (!(error instanceof SyntaxError)) throw error; }
    const indexed = listJobs(workspaceRoot).find((job) => job.id === options["job-id"]);
    if (storedJob?.pid === process.pid && indexed?.pid === process.pid) break;
    await sleep(25);
  } while (Date.now() < launchDeadline);
  if (!storedJob) {
    throw new Error(`No stored job found for ${options["job-id"]}.`);
  }

  const request = storedJob.request;
  if (!request || typeof request !== "object") {
    throw new Error(`Stored job ${options["job-id"]} is missing its task request payload.`);
  }

  const { logFile, progress } = createTrackedProgress(
    {
      ...storedJob,
      workspaceRoot
    },
    {
      logFile: storedJob.logFile ?? null
    }
  );
  await runTrackedJob(
    {
      ...storedJob,
      workspaceRoot,
      logFile
    },
    () =>
      executeTaskRun({
        ...request,
        onProgress: progress
      }),
    { logFile }
  );
}

async function handleEvents(argv) {
  const { options } = parseCommandInput(argv, {
    valueOptions: ["cwd", "poll-ms", "question-remind-ms", "exit-idle-ms", "session"],
    rejectUnknownOptions: true,
    optionContext: "events"
  });
  const pollMs = Number(options["poll-ms"] ?? 2000);
  if (!Number.isSafeInteger(pollMs) || pollMs <= 0 || pollMs > 2147483647) {
    throw new Error("--poll-ms must be a positive integer no greater than 2147483647.");
  }
  const exitIdleMs = Number(options["exit-idle-ms"] ?? 3600000);
  if (!Number.isSafeInteger(exitIdleMs) || exitIdleMs <= 0) throw new Error("--exit-idle-ms must be a positive integer.");
  const questionRemindMs = Number(options["question-remind-ms"] ?? DEFAULT_QUESTION_REMIND_MS);
  if (!Number.isSafeInteger(questionRemindMs) || questionRemindMs <= 0) throw new Error("--question-remind-ms must be a positive integer.");
  const controller = new AbortController();
  const stop = () => {
    controller.abort();
    process.stdout.write("", () => process.exit(0));
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    await streamJobEvents(resolveCommandCwd(options), { pollMs, questionRemindMs,
      exitIdleMs, signal: controller.signal, session: options.session });
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

async function enrichSingleJobStatus(snapshot) {
  const context = await readRoundContext(snapshot.workspaceRoot, snapshot.job.id);
  if (context.layout === "thread-record") {
    snapshot.job.recordId = context.recordId;
    snapshot.job.activeRoundId = context.activeRoundId;
  }
  const active = isActiveJobStatus(snapshot.job.status);
  const inactiveRound = context.layout === "thread-record" && context.activeRoundId !== snapshot.job.id;
  if (inactiveRound && (active || context.activeRoundId)) {
    snapshot.job.live = { unavailable: inactiveRoundMessage(snapshot.job.id, context.activeRoundId) };
  } else if (active) {
    snapshot.job.live ??= await liveStatus(snapshot.workspaceRoot, snapshot.job);
  }
  if (active && snapshot.job.live?.questions?.length) snapshot.job.phase = "waiting-for-answer";
  return context;
}

async function readLatestAssistantMessage(workspaceRoot, jobId) {
  let page;
  try {
    page = await readHistory(workspaceRoot, jobId);
  } catch (error) {
    if (["UNKNOWN_JOB", "ENOENT"].includes(error?.code)) return null;
    throw error;
  }
  for (let index = page.events.length - 1; index >= 0; index -= 1) {
    const event = page.events[index];
    if (event.agent || event.jobId !== jobId || event.type !== "message.completed") continue;
    if (event.payload?.message?.role !== "assistant") continue;
    const text = event.payload.message.text ?? "";
    if (text.trim()) {
      return {
        messageId: event.identity?.messageId ?? event.payload.message.messageId ?? null,
        text,
        at: event.occurredAt ?? null
      };
    }
  }
  return null;
}

export async function handleStatus(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["cwd", "timeout-ms", "poll-interval-ms"],
    rejectUnknownOptions: true,
    optionContext: "status",
    booleanOptions: ["json", "all", "wait", "brief"]
  });

  const cwd = resolveCommandCwd(options);
  const reference = positionals[0] ?? "";
  if (reference) {
    const snapshot = options.wait
      ? await waitForSingleJobSnapshot(cwd, reference, {
          timeoutMs: options["timeout-ms"],
          pollIntervalMs: options["poll-interval-ms"]
        })
      : buildSingleJobSnapshot(cwd, reference);
    await enrichSingleJobStatus(snapshot);
    const rendered = options.brief ? renderBriefJobStatus(snapshot.job) : renderJobStatusReport(snapshot.job);
    outputCommandResult(snapshot, rendered, options.json && !options.brief);
    return;
  }

  if (options.wait) {
    throw new Error("`status --wait` requires a job id.");
  }

  const report = buildStatusSnapshot(cwd, { all: options.all });
  const running = report.threads?.filter((job) => job.status === "queued" || job.status === "running") ?? report.running;
  for (const job of running) {
    job.live = await liveStatus(report.workspaceRoot, job);
    if (job.live?.questions?.length) job.phase = "waiting-for-answer";
    else if (job.live?.interrupting) job.phase = "interrupting";
  }
  if (options.brief) {
    outputResult(renderBriefStatusReport(report), false);
    return;
  }
  outputResult(renderStatusPayload(report, options.json), options.json);
}

async function queueIdleTaskMessage(cwd, reference, text) {
  if (!reference) throw new Error("Pass an explicit job ID from /codex:status.");
  const { job } = buildSingleJobSnapshot(cwd, reference);
  const context = await readRoundContext(cwd, job.id);
  const idle = context.layout === "thread-record" ? !context.activeRoundId : !isActiveJobStatus(job.status);
  if (!idle) return null;
  const threadId = job.executorSessionId ?? job.threadId;
  if (job.jobClass !== "task" || !threadId) {
    throw new Error("Queuing a follow-up requires a task with a known executor session.");
  }
  if (!text?.trim()) throw new Error("message requires text or --prompt-file.");
  const previous = job.request ?? {};
  const executor = job.executor ?? previous.executor ?? "codex";
  const write = previous.write ?? job.write ?? false;
  const sandbox = previous.sandbox ?? job.sandbox ?? (write ? "workspace-write" : "read-only");
  const network = previous.network ?? job.network ?? false;
  const prompt = text.trim();
  const metadata = buildTaskRunMetadata({ prompt, resumeLast: true, executor });
  const next = buildTaskJob(cwd, metadata, write, sandbox, network, job.label, executor);
  const request = buildTaskRequest({ ...previous, cwd: previous.cwd ?? cwd, executor, write, sandbox, network,
    prompt, resumeLast: false, resumeThreadId: threadId, forkThreadId: null, jobId: next.id });
  const { payload } = await enqueueBackgroundTask(request.cwd, next, request);
  return { jobId: job.id, queued: true, queuedJobId: payload.jobId };
}

async function handleLiveCommand(command, argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["cwd", "prompt-file", "request-id", "answers-file"],
    booleanOptions: ["json", "interrupt", "queue"]
  });
  const cwd = resolveCommandWorkspace(options);
  if (options["answers-file"]) options["answers-file"] = path.resolve(resolveCommandCwd(options), options["answers-file"]);
  const text = options["prompt-file"]
    ? fs.readFileSync(path.resolve(resolveCommandCwd(options), options["prompt-file"]), "utf8")
    : positionals.slice(1).join(" ");
  if (options.interrupt && options.queue) throw new Error("--interrupt and --queue are two different intents; pass one.");
  const queued = command === "message" && options.queue
    ? await queueIdleTaskMessage(cwd, positionals[0], text) : null;
  const result = queued ?? await sendLiveCommand(cwd, positionals[0], command, options, text);
  outputCommandResult(result, `${JSON.stringify(result, null, 2)}\n`, options.json);
}

async function handlePane(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["session", "timeout-ms"],
    booleanOptions: ["json"]
  });
  const [action = "list", ...rest] = positionals;
  const target = rest.join(" ").trim();
  if (!["list", "refresh", "forget"].includes(action) || (action === "forget" && !target)) {
    throw new Error("usage: pane [list|refresh|forget <number|part of a task name|task id>] [--session <id>] [--json]");
  }
  const sessionId = options.session ?? getCurrentClaudeSessionId();
  if (!sessionId) throw new Error("pane needs the Claude session id: run it from that session's shell, or pass --session <id>");
  const reply = await askPane(sessionId, action, target,
    options["timeout-ms"] ? { timeoutMs: Number(options["timeout-ms"]) } : {});
  outputCommandResult(reply, renderPaneReply(sessionId, reply), options.json);
}

export async function handleResult(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["cwd", "thread"],
    booleanOptions: ["json"]
  });

  const cwd = resolveCommandCwd(options);
  const reference = positionals[0] ?? "";
  if (options.thread && reference) throw new Error("Choose either a job id or --thread, not both.");
  const { workspaceRoot, job } = options.thread
    ? resolveThreadResultJob(cwd, String(options.thread))
    : resolveResultJob(cwd, reference);
  if (isActiveJobStatus(job.status)) {
    const snapshot = buildSingleJobSnapshot(workspaceRoot, job.id);
    if (isActiveJobStatus(snapshot.job.status)) {
      await enrichSingleJobStatus(snapshot);
      const latestAssistantMessage = await readLatestAssistantMessage(workspaceRoot, snapshot.job.id);
      const payload = {
        job: snapshot.job,
        storedJob: null,
        inProgress: true,
        latestAssistantMessage
      };
      outputCommandResult(payload, renderRunningJobResult(snapshot.job, latestAssistantMessage), options.json);
      return;
    }
  }
  const context = await readRoundContext(workspaceRoot, job.id);
  const receiptJob = context.layout === "thread-record" ? context.receipt.job : null;
  // A receipt written before its round's payload was stored carries neither,
  // and the job file is where the answer landed. Rounds recorded that way are
  // still on disk, so the fall back is what makes them readable again.
  const storedJob = receiptJob && (receiptJob.result || receiptJob.rendered)
    ? receiptJob
    : readStoredJob(workspaceRoot, job.id) ?? receiptJob;
  const payload = {
    job,
    storedJob
  };

  outputCommandResult(payload, renderStoredJobResult(job, storedJob), options.json);
}

function handleTaskResumeCandidate(argv) {
  const { options } = parseCommandInput(argv, {
    valueOptions: ["cwd"],
    booleanOptions: ["json"]
  });

  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveCommandWorkspace(options);
  const sessionId = getCurrentClaudeSessionId();
  const jobs = filterJobsForCurrentClaudeSession(sortJobsNewestFirst(listJobs(workspaceRoot)));
  const candidate = findLatestResumableTaskJob(jobs);

  const payload = {
    available: Boolean(candidate),
    sessionId,
    candidate:
      candidate == null
        ? null
        : {
            id: candidate.id,
            status: candidate.status,
            title: candidate.title ?? null,
            summary: candidate.summary ?? null,
            threadId: candidate.threadId,
            completedAt: candidate.completedAt ?? null,
            updatedAt: candidate.updatedAt ?? null
          }
  };

  const rendered = candidate
    ? `Resumable task found: ${candidate.id} (${candidate.status}).\n`
    : "No resumable task found for this session.\n";
  outputCommandResult(payload, rendered, options.json);
}

function isQueuedAcpRound(job) {
  return Boolean(job && job.status === "queued" && job.executor === "acp" && (job.queuedRound || job.controlEndpoint));
}

async function handleCancel(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["cwd"],
    booleanOptions: ["json", "queued"]
  });

  const cwd = resolveCommandCwd(options);
  const reference = positionals[0] ?? "";

  if (options.queued) {
    let workspaceRoot, target;
    if (reference) {
      const candidate = buildSingleJobSnapshot(cwd, reference);
      workspaceRoot = candidate.workspaceRoot;
      const context = await readRoundContext(workspaceRoot, candidate.job.id);
      const activeId = context.layout === "thread-record" && context.activeRoundId ? context.activeRoundId : candidate.job.id;
      target = activeId === candidate.job.id ? candidate.job : buildSingleJobSnapshot(workspaceRoot, activeId).job;
    } else {
      ({ workspaceRoot, job: target } = resolveCancelableJob(cwd, "", { env: process.env }));
    }
    if (!isActiveJobStatus(target.status)) throw new Error(`No active job found for "${reference || target.id}".`);
    const cleared = await cancelQueuedLiveMessages(workspaceRoot, { ...target, ...readStoredJob(workspaceRoot, target.id) }, { all: true });
    if (!cleared.attempted) throw new Error(`Executor session is not available for "${target.id}".`);
    const count = cleared.count ?? 0;
    const payload = { jobId: target.id, status: target.status, queuedCancelled: count, removedJobIds: cleared.removedJobIds ?? [] };
    outputCommandResult(payload, count > 0
      ? `Cancelled ${count} queued message${count === 1 ? "" : "s"} for ${target.id}.\n`
      : `No queued messages to cancel for ${target.id} (0 removed).\n`, options.json);
    return;
  }

  let resolved;
  if (reference) {
    const candidate = buildSingleJobSnapshot(cwd, reference);
    if (isQueuedAcpRound(candidate.job)) {
      resolved = candidate;
    } else {
      const context = await readRoundContext(candidate.workspaceRoot, candidate.job.id);
      if (context.layout === "thread-record") {
        await requireActiveRound(candidate.workspaceRoot, candidate.job);
        if (!isActiveJobStatus(candidate.job.status)) throw new Error(`No active job found for "${reference}".`);
        resolved = candidate;
      }
    }
  }
  let { workspaceRoot, job } = resolved ?? resolveCancelableJob(cwd, reference, { env: process.env });
  let existing = readStoredJob(workspaceRoot, job.id) ?? {};

  if (isQueuedAcpRound({ ...job, ...existing })) {
    const result = await cancelQueuedLiveMessages(workspaceRoot, { ...job, ...existing }, { all: false });
    if (result.cancelled) {
      const payload = { jobId: job.id, status: "cancelled", title: job.title, queuedCancelled: 1,
        turnInterruptAttempted: false, turnInterrupted: false };
      outputCommandResult(payload, `Cancelled 1 queued message (${job.id}).\n`, options.json);
      return;
    }
    if (!result.alreadyStarted) throw new Error(`No queued message found for "${job.id}".`);
    existing = { ...existing, status: "running", queuedRound: false, ...(result.turnId && !existing.turnId ? { turnId: result.turnId } : {}) };
    job = { ...job, ...existing };
  }

  const threadId = existing.threadId ?? job.threadId ?? null;
  const turnId = existing.turnId ?? job.turnId ?? null;
  const interrupt = await cancelLiveJob(cwd, { ...job, ...existing, threadId, turnId });
  if (interrupt.attempted) {
    appendLogLine(
      job.logFile,
      interrupt.interrupted
        ? `Requested Codex turn interrupt for ${turnId} on ${threadId}.`
        : `Codex turn interrupt failed${interrupt.detail ? `: ${interrupt.detail}` : "."}`
    );
  }

  // ACP acknowledges the ended turn before its worker persists the result and
  // fails queued rounds. Let that worker finish instead of killing its group.
  if (job.executor === "acp" && interrupt.interrupted) {
    const status = interrupt.terminal?.status ?? "cancelled";
    const payload = { jobId: job.id, status, title: job.title,
      turnInterruptAttempted: true, turnInterrupted: true };
    outputCommandResult(payload, status === "cancelled" ? renderCancelReport(job)
      : `Job ${job.id} ended ${status} while cancellation was requested.\n`, options.json);
    return;
  }

  if (isQueuedAcpRound({ ...job, ...existing })) {
    throw new Error(`Refusing to terminate shared worker for queued ACP round ${job.id}.`);
  }
  terminateProcessTree(job.pid ?? Number.NaN);
  appendLogLine(job.logFile, "Cancelled by user.");

  const completedAt = nowIso();
  const nextJob = {
    ...job,
    status: "cancelled",
    phase: "cancelled",
    pid: null,
    completedAt,
    errorMessage: "Cancelled by user."
  };

  writeJobFile(workspaceRoot, job.id, {
    ...existing,
    ...nextJob,
    cancelledAt: completedAt
  });
  upsertJob(workspaceRoot, {
    id: job.id,
    status: "cancelled",
    phase: "cancelled",
    pid: null,
    errorMessage: "Cancelled by user.",
    completedAt
  });

  const payload = {
    jobId: job.id,
    status: "cancelled",
    title: job.title,
    turnInterruptAttempted: interrupt.attempted,
    turnInterrupted: interrupt.interrupted
  };

  outputCommandResult(payload, renderCancelReport(nextJob), options.json);
  await finishObservedJob(workspaceRoot, job.id);
}

async function main() {
  const [subcommand, ...argv] = process.argv.slice(2);
  if (!subcommand || subcommand === "help" || subcommand === "--help") {
    printUsage();
    return;
  }

  switch (subcommand) {
    case "gc": {
      const { options } = parseCommandInput(argv, { booleanOptions: ["dry-run", "json"], rejectUnknownOptions: true });
      const result = gcPluginState({ dryRun: Boolean(options["dry-run"]) });
      if (options.json) outputResult(result, true);
      else if (result.skipped) console.log(`GC skipped: ${result.skipped}`);
      else {
        for (const row of result.candidates) console.log(`${result.dryRun ? "Would delete" : "Deleted"} ${row.stateDir} (${row.reason}, ${row.bytes} bytes, ${row.jobs} jobs)`);
        for (const [rule, total] of Object.entries(result.summary.byRule)) console.log(`${rule}: ${total.directories} directories, ${total.bytes} bytes, ${total.jobs} jobs`);
        console.log(`Total: ${result.summary.directories} directories, ${result.summary.bytes} bytes, ${result.summary.jobs} jobs; ${result.prunedEntries} index entries pruned`);
      }
      break;
    }
    case "observe":
      await handleObserve(argv);
      break;
    case "tasks":
      await handleTasks(argv);
      break;
    case "setup":
      await handleSetup(argv);
      break;
    case "review":
      await handleReview(argv);
      break;
    case "adversarial-review":
      await handleReviewCommand(argv, {
        reviewName: "Adversarial Review"
      });
      break;
    case "task":
      await handleTask(argv);
      break;
    case "compact":
      await handleCompact(argv);
      break;
    case "transfer":
      await handleTransfer(argv);
      break;
    case "task-worker":
      await handleTaskWorker(argv);
      break;
    case "status":
      await handleStatus(argv);
      break;
    case "events":
      await handleEvents(argv);
      break;
    case "message":
    case "answer":
      await handleLiveCommand(subcommand, argv);
      break;
    case "notify-director":
      await handleNotifyDirector(argv);
      break;
    case "ask-director":
      await handleAskDirector(argv);
      break;
    case "result":
      await handleResult(argv);
      break;
    case "task-resume-candidate":
      handleTaskResumeCandidate(argv);
      break;
    case "cancel":
      await handleCancel(argv);
      break;
    case "pane":
      await handlePane(argv);
      break;
    default:
      throw new Error(`Unknown subcommand: ${subcommand}`);
  }
}

// Run only as the entry point (tests import this module); compare real paths so a symlinked invocation still runs.
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  });
}
