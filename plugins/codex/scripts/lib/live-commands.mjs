import fs from "node:fs";
import path from "node:path";
import { buildSingleJobSnapshot } from "./job-control.mjs";
import { readRoundContext } from "./history-resolver.mjs";
import { ObservationClient } from "./observation-client.mjs";

const FREEHAND_STEER_NOTE = "Delivered by interrupting the active Freehand turn (any running command was cancelled) and continuing in the same session with a replan instruction.";

function isFreehandPreset(job) {
  return job?.executor === "acp" && job?.request?.executorPreset === "freehand";
}

function freehandSteerPrompt(text) {
  return [{
    type: "text",
    text: `中途纠正（上一轮已被打断，正在运行的命令已取消）：${text}\n先结合这条纠正和已完成的工作重新规划剩余步骤，再继续完成原任务。`
  }];
}

function executorSessionId(job) {
  return job.executorSessionId ?? job.threadId ?? null;
}

async function withLiveClient(cwd, job, action, options = {}) {
  const client = await ObservationClient.connect(cwd, { ...options, job });
  try {
    return await action(client);
  } finally {
    await client.close();
  }
}

export function inactiveRoundMessage(jobId, activeRoundId) {
  return activeRoundId
    ? `Job ${jobId} is not the active round; active job is ${activeRoundId}.`
    : `Job ${jobId} has finished (no active round). Read its output with result, or start a new round on this thread with message (delivery: "queue") or dispatch (mode: "continue").`;
}

export async function requireActiveRound(cwd, job) {
  const context = await readRoundContext(cwd, job.id);
  if (context.layout === "thread-record" && context.activeRoundId !== job.id) {
    throw Object.assign(new Error(inactiveRoundMessage(job.id, context.activeRoundId)), {
      code: "STALE_ROUND", activeRoundId: context.activeRoundId
    });
  }
  return context;
}

export async function liveStatus(cwd, job, options = {}) {
  try {
    return await withLiveClient(cwd, job, (client) => client.request("executor/status", {
      jobId: job.id,
      executor: job.executor ?? "codex",
      executorSessionId: executorSessionId(job)
    }), { brokerTimeoutMs: 5000, ...options });
  } catch (error) {
    return { unavailable: error.message };
  }
}

export async function acknowledgeNotifications(cwd, job, ids) {
  return withLiveClient(cwd, job, (client) => client.request("executor/ack-notifications", {
    jobId: job.id,
    executorSessionId: executorSessionId(job),
    ids
  }), { brokerTimeoutMs: 5000 });
}

export async function sendLiveCommand(cwd, reference, command, options, text) {
  if (!reference) throw new Error("Pass an explicit job ID from /codex:status.");
  const { job } = buildSingleJobSnapshot(cwd, reference);
  await requireActiveRound(cwd, job);
  if (job.jobClass !== "task" || job.status !== "running" || !executorSessionId(job)) {
    throw new Error("This command requires a running task with a known executor session and turn.");
  }
  return withLiveClient(cwd, job, async (client) => {
    const params = { jobId: job.id, executorSessionId: executorSessionId(job), turnId: job.turnId };
    if (command === "answer") {
      if (!options["request-id"] || !options["answers-file"]) throw new Error("answer requires --request-id and --answers-file.");
      const snapshot = await client.request("executor/status", params);
      const question = snapshot.questions.find((item) => String(item.requestId) === options["request-id"]);
      if (!question) throw new Error("No matching pending question. Refresh /codex:status.");
      const answers = JSON.parse(fs.readFileSync(path.resolve(cwd, options["answers-file"]), "utf8"));
      if (question.kind === "permission") {
        const selected = answers?.optionId?.answers;
        const answer = Array.isArray(selected) && selected.length === 1 ? selected[0] : null;
        const offeredOptions = question.questions.find((item) => item.id === "optionId")?.options ?? [];
        const matchingLabels = offeredOptions.filter((option) => option.label === answer);
        const option = offeredOptions.find((option) => option.value === answer) ??
          (matchingLabels.length === 1 ? matchingLabels[0] : null);
        if (typeof answer !== "string" || !option) {
          throw new Error("Answer a permission with exactly one offered option value or unique label under optionId.");
        }
        return client.request("executor/answer-permission", { ...params, turnId: question.turnId,
          requestId: question.requestId, outcome: "selected", optionId: option.value });
      }
      return client.request("executor/answer-question", { ...params, turnId: question.turnId,
        requestId: question.requestId, action: "accept", values: answers });
    }
    if (!text?.trim()) throw new Error("message requires text or --prompt-file.");
    if (!job.turnId) throw new Error("The task is still starting. Refresh /codex:status before sending a message.");
    if (options.interrupt && options.queue) throw new Error("--interrupt and --queue are two different intents; pass one.");
    const prompt = [{ type: "text", text: text.trim() }];
    let result;
    if (options.interrupt) {
      result = await client.request("executor/interrupt-turn", { ...params, replacementPrompt: prompt });
    } else if (options.queue) {
      result = await client.request("executor/queue-turn", { ...params, prompt });
    } else {
      const status = await client.request("executor/status", params);
      if (!status.capabilities?.midTurnSteer) {
        if (isFreehandPreset(job)) {
          result = await client.request("executor/interrupt-turn", {
            ...params,
            replacementPrompt: freehandSteerPrompt(text.trim())
          });
          result = { ...result, delivery: "interrupt", note: FREEHAND_STEER_NOTE };
        } else {
          throw new Error("This executor cannot add a message to the active turn. Retry with --queue, or --interrupt to cancel the active turn first.");
        }
      } else {
        result = await client.request("executor/steer", { ...params, prompt });
      }
    }
    return { jobId: job.id, ...result };
  });
}

export async function cancelQueuedLiveMessages(cwd, job, { all = false } = {}) {
  const sessionId = executorSessionId(job);
  if (!sessionId && !job.controlEndpoint) return { attempted: false, cancelled: false, count: 0, removedJobIds: [] };
  const result = await withLiveClient(cwd, job, (client) => client.request("executor/cancel-queued", {
    jobId: job.id,
    executorSessionId: sessionId,
    all
  }), { brokerTimeoutMs: 5000 });
  return { attempted: true, ...result };
}

export async function cancelLiveJob(cwd, job) {
  await requireActiveRound(cwd, job);
  const sessionId = executorSessionId(job);
  if (!sessionId || !job.turnId) return { attempted: false, interrupted: false, detail: "missing executorSessionId or turnId" };
  try {
    const result = await withLiveClient(cwd, job, (client) => client.request("executor/cancel-job", {
      jobId: job.id,
      executorSessionId: sessionId,
      turnId: job.turnId
    }), { brokerTimeoutMs: 15000 });
    return { attempted: true, interrupted: Boolean(result.interrupted), transport: job.executor ?? "codex", detail: result.note ?? null,
      terminal: result.terminal ?? null };
  } catch (error) {
    return { attempted: true, interrupted: false, transport: job.executor ?? "codex", detail: error.message };
  }
}
