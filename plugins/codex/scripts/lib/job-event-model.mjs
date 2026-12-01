import { DEFAULT_INPUT_TIMEOUT_MS } from "./live-turn-control.mjs";

const oneLine = (text) => String(text ?? "").replace(/\r?\n/g, " ⏎ ");
// A row is one line, so a preview is flattened -- except a message's, whose
// paragraphs are what the pane draws as Markdown. Flattening here is what the
// per-type check in updateTail cannot undo: by then the breaks are gone.
function preview(text, limit, keepLines = false) {
  const source = String(text ?? "").slice(0, limit * 2 + 2);
  const characters = [...(keepLines ? source : oneLine(source))];
  return characters.length > limit ? `${characters.slice(0, limit - 1).join("")}…` : characters.join("");
}
// The kinds the live renderer wraps rather than clipping to a single row; kept
// in step with PROSE in hooks/live-tool-row/view.ts.
// The keys an answer must use. The director cannot answer a structured question
// without them, and an event line is often all it has read.
export function questionIds(fields) {
  const ids = (fields ?? []).map((field) => field?.id).filter((id) => id != null && id !== "");
  return ids.length ? ` ids=${ids.join(",")}` : "";
}

// The whole of a structured question on one line: every question with its id
// when there are several, and every option with the trade-off its description
// gives. The director answers from this line alone, without the trace the
// executor built the question from, so it is cut only at a length no real
// question reaches. Accepts the executor's questions ({ question, options })
// and the canonical fields ({ description, title, options }).
export const QUESTION_TEXT_LIMIT = 1500;
export function questionText(questions, message, limit = QUESTION_TEXT_LIMIT) {
  const flat = (text) => String(text ?? "").replace(/\s*[\r\n]+\s*/g, " ").trim();
  // Fields that carry nothing but their ids leave the wording to the message.
  const list = (questions ?? []).filter(Boolean);
  const said = list.some((question) => question.question ?? question.description ?? question.title ?? question.options?.length);
  const text = said
    ? list.map((question) => {
      const body = flat(question.question ?? question.description ?? question.title);
      const options = (question.options ?? []).map((option) => {
        const label = flat(option?.label ?? option?.value ?? option);
        const detail = flat(option?.description);
        return detail ? `${label} (${detail})` : label;
      }).filter(Boolean);
      return [list.length > 1 ? `[${question.id ?? "question"}]` : "", body,
        options.length ? `Options: ${options.join("; ")}.` : ""].filter(Boolean).join(" ");
    }).join(" | ")
    : flat(message);
  const characters = [...text];
  return characters.length > limit ? `${characters.slice(0, limit - 1).join("")}…` : text;
}

export function questionStatusLine(question) {
  return `QUESTION request=${question.requestId}${questionIds(question.questions)} ${questionText(question.questions, question.message)}`;
}

export function pendingQuestionSteerMessage(questions) {
  const detail = (questions ?? []).map(questionStatusLine).join(" | ");
  return `Steer is unavailable while a question is pending; answer it with answer, or resend message with delivery: "queue" (next turn) or delivery: "interrupt" (cancel this turn).${detail ? ` ${detail}` : ""}`;
}

const PROSE = /^(message|reasoning|question|director|control|source|plan|tool\.progress|job\.(failed|cancelled))/;
const isDelta = (event) => event.type.endsWith(".delta") || event.type === "reasoning.summary.part";
const terminal = (status) => ["completed", "failed", "cancelled"].includes(status);

function unwrapCommand(command) {
  const match = String(command ?? "").match(/^(?:\/(?:[^\s/]+\/)*)?(?:zsh|bash|sh)\s+-(?:lc|cl|c)\s+([\s\S]+)$/);
  if (!match) return command ?? "";
  const argument = match[1].trim();
  if (!["'", '"'].includes(argument[0])) return command;
  let quote = null;
  let result = "";
  for (let index = 0; index < argument.length; index++) {
    const character = argument[index];
    if (quote === "'") {
      if (character === "'") quote = null;
      else result += character;
    } else if (character === "\\") {
      if (index + 1 === argument.length) return command;
      const next = argument[index + 1];
      if (!quote || /[$`"\\\n]/.test(next)) {
        if (next !== "\n") result += next;
        index++;
      } else result += character;
    } else if (quote === '"') {
      if (character === '"') quote = null;
      else result += character;
    } else if (["'", '"'].includes(character)) quote = character;
    else {
      if (/[\s;|&<>()$`#]/.test(character)) return command;
      result += character;
    }
  }
  return quote ? command : result;
}

function blockText(block) {
  if (block?.type === "text") return block.text;
  if (block?.type === "image") return "[image]";
  if (block?.type === "audio") return "[audio]";
  if (block?.type === "resource_link") return `[resource: ${block.title ?? block.name}]`;
  if (block?.type === "resource") return `[resource: ${block.resource?.uri ?? "embedded"}]`;
  return block ? `[${block.type ?? "content"}]` : "";
}

function eventEntityKey(event) {
  const identity = event.identity;
  const id = identity.messageId ?? identity.toolCallId;
  return id == null ? null : JSON.stringify([identity.sessionId, identity.turnId, id]);
}

function eventAgent(event, view) {
  if (event.agent) return event.agent;
  const id = event.identity.agentId;
  const known = id ? view?.subAgents?.find((entry) => entry.threadId === id) : null;
  return known ? { id, path: known.path, parentId: null } : null;
}

// Named the way Claude Code names its own file tools, so a row reads as the
// edit it was: `Update(src/a.ts) +3 −1`.
export const FILE_VERBS = { add: "Write", update: "Update", delete: "Delete", move: "Move" };

export function renderJobEvent(event, { verbose = false, tail = false } = {}) {
  const text = renderEventText(event, { verbose, tail });
  if (text == null || !event.agent) return text;
  const prefixed = `[${oneLine(event.agent.path)}] ${text}`;
  return !verbose && /^(message|reasoning)\./.test(event.type) ? preview(prefixed, 300) : prefixed;
}

function renderEventText(event, { verbose = false, tail = false } = {}) {
  const p = event.payload;
  if (isDelta(event)) {
    if (!verbose) return null;
    const delta = p.delta ?? blockText(p.block) ?? `part ${p.summaryIndex ?? ""}`;
    return oneLine(`${event.type}: ${delta}`);
  }
  let text;
  switch (event.type) {
    case "agent.activity": text = `⇢ sub-agent ${p.path} ${p.status}`; break;
    case "job.started": text = "Job started"; break;
    case "job.completed": text = "Job completed"; break;
    case "job.failed": case "job.cancelled": {
      const detail = trimmed(p.error?.message) ?? trimmed(p.reason?.message);
      text = detail ? `Job ${event.type.slice(4)}: ${detail}` : `Job ${event.type.slice(4)}`;
      break;
    }
    case "turn.started": text = verbose ? `Turn started ${event.identity.turnId ?? ""}` : "Turn started"; break;
    case "turn.completed": text = `Turn ${p.status}${verbose ? ` ${event.identity.turnId ?? ""}` : ""}`; break;
    case "command.started": text = `$ ${tail ? unwrapCommand(p.command) : p.command ?? ""}`; break;
    case "command.completed": text = `$ ${tail ? unwrapCommand(p.command) : p.command ?? ""}${tail ? "" : ` (exit ${p.exitCode ?? "?"})`}${!tail && p.outputText ? `\n${verbose ? p.outputText : preview(p.outputText, 120)}` : ""}`; break;
    case "command.interaction":
      if (tail && !String(p.stdin ?? "")) return null;
      text = `stdin ${p.processId ?? ""}: ${p.stdin ?? ""}`;
      break;
    case "message.completed":
      if (!verbose && p.message.role === "user") return null;
      text = verbose ? `${p.message.role ?? "assistant"}: ${p.message.text ?? ""}` : preview(`assistant: ${p.message.text ?? ""}`, 300);
      break;
    case "reasoning.completed": {
      const body = p.message.text ?? "";
      if (!verbose && !String(body).trim()) return null;
      text = `reasoning: ${body}`;
      break;
    }
    case "fileChange.started": case "fileChange.patch.updated": case "fileChange.completed":
      text = `${(p.files ?? []).map((file) => `${FILE_VERBS[file.kind] ?? "Edit"}(${file.path})${file.additions == null ? "" : ` +${file.additions} −${file.deletions}`}`).join(", ")}${p.status === "failed" ? " · failed" : ""}`;
      break;
    case "usage.updated": {
      if (!verbose) return null;
      const usage = p.usage;
      text = `Tokens: input=${usage.inputTokens ?? 0} output=${usage.outputTokens ?? 0} cached=${usage.cachedInputTokens ?? 0}`;
      break;
    }
    case "question.opened": text = `Question request=${p.requestId}${questionIds(p.fields)}: ${questionText(p.fields, p.message)}`; break;
    case "question.resolved": text = `director → answer delivered request=${p.requestId}`; break;
    case "question.closed": text = `Question resolved request=${p.requestId}`; break;
    case "director.notified":
      if (event.identity?.messageId) return null;
      text = `notify_director: ${p.message ?? ""}`;
      break;
    case "control.message.updated": {
      if (p.cancelled) return verbose ? `director → queued message cancelled${p.message ? `: ${p.message}` : ""}` : null;
      const label = p.mode === "interrupt" ? "interrupt" : p.mode === "steer" ? "steer" : p.mode === "queued" ? "queue" : "message";
      text = `director → ${label}: ${p.message ?? ""}`;
      break;
    }
    case "tool.started": case "tool.updated": case "tool.completed": {
      const tool = p.tool;
      if (!verbose && tool.name === "userMessage") return null;
      // A tool that calls itself an edit and touches no file is not doing the
      // work the reader is watching: Qoder maintains its task list this way,
      // and the plan at the pane's foot already says what it changed.
      if (!verbose && !(tool.files ?? []).length && ["edit", "delete", "move"].includes(tool.kind)) return null;
      // A tool that has not said what it is working on yet draws a bullet with
      // nothing after it; the completed event carries the whole row.
      if (!verbose && event.type === "tool.started" && !String(tool.title ?? "").trim()) return null;
      const lifecycle = event.type === "tool.started" ? "started" : event.type === "tool.completed" ? tool.status : "updated";
      text = `${tool.name ?? "Tool"} ${lifecycle}: ${tool.title ?? ""}`;
      break;
    }
    case "tool.progress": text = p.message ?? ""; break;
    case "plan.updated": text = `Plan: ${p.markdown ?? ""} ${(p.entries ?? []).map((step) => `${step.status}: ${step.content}`).join("; ")}`; break;
    case "mcp.startup.updated": {
      const detail = trimmed(p.error) ?? trimmed(p.failureReason);
      text = `MCP ${p.name || "server"}: ${p.status}${detail ? ` — ${detail}` : ""}`;
      break;
    }
    case "model.rerouted": {
      const route = [trimmed(p.fromModel), trimmed(p.toModel)].filter(Boolean).join(" → ");
      text = `Model rerouted${route ? `: ${route}` : ""}${trimmed(p.reason) ? ` (${trimmed(p.reason)})` : ""}`;
      break;
    }
    case "source.error": text = `Error: ${p.message ?? "Unknown error"}`; break;
    case "source.warning": text = `Warning: ${p.message ?? ""}`; break;
    default: return null;
  }
  // A line-oriented stream gets one line per event. A tail row is drawn, and
  // the renderer wraps the kinds that are prose, so what it does with the
  // breaks is updateTail's call to make.
  return tail ? text : oneLine(text);
}

// What the agent was asked is the one thing the pane never showed: the brief
// travels in a file and the trace starts at what the agent did. The worker
// prepends a fixed note to every brief and marks where the brief begins, so
// the note stays out of the row.
export function briefOf(job) {
  const prompt = job.request?.prompt;
  if (typeof prompt !== "string" || !prompt.trim()) return null;
  const marker = prompt.lastIndexOf("---- Brief ----");
  if (marker >= 0) return prompt.slice(marker + "---- Brief ----".length).trim() || null;
  const note = prompt.indexOf("\n---- Director note ----");
  return (note < 0 ? prompt : prompt.slice(0, note)).trim() || null;
}

function emptyUsage(complete = true) {
  return { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, complete };
}

const trimmed = (value) => (typeof value === "string" && value.trim() ? value.trim() : null);

// What the task runs on. A Codex turn is started with the pair the request
// names, and that is the pair. An ACP session is told a model and asks for an
// effort, and which rung took effect is settled with the agent when the session
// is set up: the record then holds it as `executorEffort`, possibly one below
// what was asked for. The effective value wins; the request stands in until the
// session reports. A session that came up without one runs on the agent's own
// default, which the record cannot name.
export function jobConfig(job) {
  const request = job?.request ?? {};
  if ((job?.executor ?? "codex") === "acp") {
    return { model: trimmed(request.executorModel),
      effort: trimmed(job.executorEffort) ?? (job.executorSessionId ? null : trimmed(request.executorEffort)) };
  }
  return { model: trimmed(request.model), effort: trimmed(request.effort) };
}

// The executor label a task list shows. An ACP dispatch is not always Qoder:
// the command it was launched from names dsh, qoder, or some other agent, and a
// record written before the launch was observed has nothing else to go on.
export function executorView(job) {
  const executor = job?.executor ?? "codex";
  const command = String(job?.request?.executorCommand ?? "").replace(/\\/g, "/").split("/").at(-1);
  const acpLabel = /^dsh(?:-[\w-]+)?(?:\.(?:exe|cmd))?$/i.test(command) ? "DSH"
    : /^qoder(?:cli)?(?:\.(?:exe|cmd))?$/i.test(command) ? "Qoder"
    : /^agy(?:_acp_server)?(?:\.(?:par|exe))?$/i.test(command) ? "Antigravity"
    : /^(?:cc-acp|claude-agent-acp)(?:\.(?:mjs|js|exe|cmd))?$/i.test(command) ? "CCA" : "ACP";
  return { kind: executor, label: executor === "acp" ? acpLabel : "Codex" };
}

export function createLiveView(job, options = {}) {
  const view = {
    schemaVersion: 1,
    jobId: job.id ?? job.jobId,
    label: job.label ?? job.title ?? job.kindLabel ?? job.id ?? job.jobId,
    status: job.status ?? "running",
    startedAt: job.startedAt ?? job.createdAt ?? null,
    endedAt: job.completedAt ?? null,
    threadId: job.executorSessionId ?? job.threadId ?? null,
    turnId: job.turnId ?? null,
    executor: executorView(job),
    ...jobConfig(job),
    activeCommands: [],
    lastMessage: null,
    files: [],
    usage: emptyUsage(!job.request?.resumeThreadId),
    pendingQuestion: null,
    prompt: briefOf(job),
    plan: null,
    history: { committedSeq: "0", continuity: "complete" },
    tail: [],
    _items: {},
    _usage: {},
    _resumed: Boolean(job.request?.resumeThreadId)
  };
  if (options.recordId) {
    Object.assign(view, { recordId: options.recordId, activeRoundId: null, latestRoundId: null, rounds: [] });
  }
  return view;
}

function roundFor(view, event) {
  if (!Array.isArray(view.rounds)) return null;
  let round = view.rounds.find((entry) => entry.jobId === event.jobId);
  if (!round) {
    round = { jobId: event.jobId, sessionId: null, label: null, prompt: null, executorTurnIds: [], firstSeq: String(event.seq),
      lastSeq: String(event.seq), usage: emptyUsage(true), result: null, status: "running", startedAt: null, endedAt: null };
    view.rounds.push(round);
  }
  round.firstSeq ??= String(event.seq);
  round.lastSeq = String(event.seq);
  if (event.type !== "usage.updated" && event.identity.turnId && !round.executorTurnIds.includes(event.identity.turnId)) {
    round.executorTurnIds.push(event.identity.turnId);
  }
  return round;
}

function updateTail(view, event, text, key = null, body = null) {
  if (text == null || event.type === "turn.started" || event.type === "turn.completed") return;
  // A row is one line, except the kinds the renderer wraps as prose: their
  // paragraphs are what makes them readable, and flattening here leaves the
  // renderer nothing to restore. A command keeps the fold, which the renderer
  // splits on to draw its failing output.
  const row = { seq: String(event.seq), at: event.occurredAt, type: event.type,
    text: PROSE.test(event.type) ? String(text ?? "") : oneLine(text) };
  if (event.type === "question.resolved" && event.payload.values) {
    row.answer = Object.entries(event.payload.values).map(([id, value]) => {
      const answers = Array.isArray(value?.answers) ? value.answers : Array.isArray(value) ? value : [value];
      return `${id}: ${answers.join("\n")}`;
    }).join("\n");
  }
  // A row holds a preview; lastMessage holds the whole answer. Writing that
  // resumed after a tool has a row per stretch, so a row says where its own
  // stretch begins and the reader takes the rest from lastMessage.
  if (/^message\./.test(event.type) && key) row.from = String(view._items[key]?.shown ?? 0);
  // The preview is what a one-row card has room for. The pane draws the whole
  // trace, and an earlier message cut to it there reads as the answer broken
  // off mid-sentence the moment the next one begins, so the row also keeps its
  // stretch whole -- bounded like the pane's own cut.
  if (body != null) row.body = body.slice(0, 40000);
  const agent = event.type === "agent.activity" ? { id: event.payload.agentId, path: event.payload.path } : eventAgent(event, view);
  if (agent?.id) row.agentThreadId = agent.id;
  if (event.agent) {
    row.agent = event.agent.path;
    row.text = `[${oneLine(row.agent)}] ${row.text}`;
    if (/^(message|reasoning)\./.test(event.type)) row.text = preview(row.text, 300, /^message\./.test(event.type));
  }
  // A command may be a heredoc and carry newlines of its own, so its output
  // travels beside it rather than joined to it: in one string the renderer
  // cannot tell where the command ends and the output begins.
  const output = key ? view._items[key]?.outputPreview : null;
  if (output && event.type.startsWith("command.")) row.output = output;
  if (event.type.startsWith("fileChange.")) {
    row.files = (event.payload.files ?? []).map(({ path, kind, additions, deletions }) => ({ path, kind, additions, deletions }));
    row.status = event.payload.status;
  }
  if (event.type === "command.completed") {
    row.status = event.payload.status;
    row.exitCode = typeof event.payload.exitCode === "number" ? event.payload.exitCode : null;
    row.durationMs = typeof event.payload.durationMs === "number" ? event.payload.durationMs : null;
  }
  const prior = key && view._items[key]?.tailSeq;
  const index = prior ? view.tail.findIndex((entry) => entry.seq === prior) : -1;
  // Reasoning arrives as one block at the end of a turn, so it is the one kind
  // still worth moving: its row was opened when the thinking began.
  const moveToEnd = index >= 0 && index < view.tail.length - 1 && event.type === "reasoning.completed";
  row.positionSeq = index >= 0 && !moveToEnd ? view.tail[index].positionSeq ?? view.tail[index].seq : row.seq;
  if (moveToEnd) view.tail.splice(index, 1);
  if (index >= 0 && !moveToEnd) view.tail[index] = row;
  else view.tail.push(row);
  if (key) {
    view._items[key] ??= {};
    view._items[key].tailSeq = row.seq;
  }
  view.tail = view.tail.slice(-200);
}

export function applyJobEvent(view, event, options = {}) {
  const p = event.payload;
  const identity = event.identity;
  view._items ??= {};
  view._usage ??= {};
  view.history.committedSeq = String(event.seq);
  const round = roundFor(view, event);
  const child = Boolean(event.agent);
  const turnAfterTerminal = !child && event.type === "turn.started" && terminal(view.status);
  if (!turnAfterTerminal && !child && identity.sessionId && (!view.threadId || identity.sessionId === view.threadId)) {
    view.threadId = identity.sessionId;
    if (identity.turnId) view.turnId = identity.turnId;
  }
  const key = eventEntityKey(event);
  const entityId = identity.messageId ?? identity.toolCallId;
  const legacyKey = entityId == null ? null : `${identity.sessionId}:${identity.turnId}:${entityId}`;
  if (key && legacyKey && key !== legacyKey && !view._items[key] && view._items[legacyKey]) {
    view._items[key] = view._items[legacyKey];
    delete view._items[legacyKey];
    for (const command of view.activeCommands) if (command._key === legacyKey) command._key = key;
  }
  const state = key ? (view._items[key] ??= { text: "", summary: [], output: "" }) : null;
  let text = renderEventText(event, { tail: true });
  let tailKey = null;
  let whole = null;
  switch (event.type) {
    case "agent.activity": {
      // A child that messages its parent reports the parent as the agent it
      // acted on; the job's own thread is not one of its sub-agents.
      if (p.agentId === view.threadId) { tailKey = key; break; }
      view.subAgents ??= [];
      const threadId = p.agentId;
      let agent = view.subAgents.find((entry) => entry.threadId === threadId);
      if (!agent) {
        agent = { threadId, path: p.path, status: p.status, startedAt: p.status === "started" ? event.occurredAt : null,
          endedAt: null, startedSeq: String(event.seq) };
        view.subAgents.push(agent);
      }
      agent.path = p.path;
      // What the agent was asked for is settled when it starts and belongs on
      // its own line; what it is doing now moves, and the report it ends with
      // is the last of it. One field for both meant the first tool call it
      // made erased the ask.
      if (p.detail && p.status === "started") agent.task ??= preview(String(p.detail), 200);
      else if (p.detail) agent.lastActivity = preview(String(p.detail), 300);
      if (p.status !== "interacted" && (p.status !== "completed" || agent.status !== "failed")) agent.status = p.status;
      if (p.status === "started") { agent.startedAt ??= event.occurredAt; agent.endedAt = null; }
      if (["interrupted", "completed"].includes(p.status)) agent.endedAt = event.occurredAt;
      tailKey = key;
      break;
    }
    case "job.started": {
      view.status = "running";
      const wasQueued = Boolean(view.queuedPrompts?.some((prompt) => prompt.jobId === event.jobId));
      if (view.queuedPrompts) view.queuedPrompts = view.queuedPrompts.filter(prompt => prompt.jobId !== event.jobId);
      if (round) {
        view.jobId = event.jobId;
        view.label = p.label ?? view.label;
        view.prompt = p.prompt ?? null;
        view.activeRoundId = event.jobId;
        view.latestRoundId = event.jobId;
        view.endedAt = null;
        view.startedAt ??= p.startedAt ?? event.occurredAt;
        view._resumed = Boolean(p.resumed);
        Object.assign(round, { sessionId: p.sessionId ?? null, label: p.label ?? null, prompt: p.prompt ?? null,
          ...(wasQueued ? { queued: true } : {}),
          status: "running", startedAt: p.startedAt ?? event.occurredAt, endedAt: null, result: null });
      } else view.startedAt = p.startedAt ?? view.startedAt ?? event.occurredAt;
      break;
    }
    case "job.completed": case "job.failed": case "job.cancelled":
      view.status = event.type.slice(4);
      view.endedAt = p.completedAt ?? event.occurredAt;
      view.activeCommands = [];
      view.pendingQuestion = null;
      if (view.queuedPrompts) view.queuedPrompts = view.queuedPrompts.filter((prompt) => prompt.mode !== "steer");
      if (round) {
        round.status = event.type.slice(4);
        round.endedAt = p.completedAt ?? event.occurredAt;
        round.result = p.result ?? null;
        view.latestRoundId = event.jobId;
        if (view.activeRoundId === event.jobId) view.activeRoundId = null;
      }
      break;
    case "turn.started":
      if (!child && turnAfterTerminal) {
        options.onDiagnostic?.(`Ignored turn.started for terminal job ${view.jobId} (${view.status}): event job=${event.jobId}, session=${identity.sessionId ?? "unknown"}, turn=${identity.turnId ?? "unknown"}, terminal turn=${view.turnId ?? "unknown"}`);
      } else if (!child) {
        view.status = "running";
        view.pendingQuestion = null;
        if (view.queuedPrompts?.length) {
          view.queuedPrompts = view.queuedPrompts.filter((prompt) =>
            !(prompt.mode === "steer" && (!identity.turnId || !prompt.turnId || prompt.turnId !== identity.turnId)));
        }
        if (view._startingPrompt) {
          const prompt = view._startingPrompt;
          const selected = new Set(prompt.seqs ?? [prompt.seq]);
          view.queuedPrompts = view.queuedPrompts.filter(item => !selected.has(item.seq));
          updateTail(view, { ...event, type: "control.message.updated" }, `director → queue: ${prompt.text}`);
          delete view._startingPrompt;
        }
      }
      break;
    case "turn.completed": {
      view.activeCommands = view.activeCommands.filter((command) => view._items[command._key]?.turnId !== identity.turnId);
      const messages = p.queuedMessages ?? (p.queuedMessage == null ? null : [p.queuedMessage]);
      if (!child && messages) {
        const pending = [...(view.queuedPrompts ?? [])];
        const selected = messages.flatMap(message => {
          const index = pending.findIndex(prompt => !prompt.jobId && prompt.mode !== "steer" && prompt.text === message);
          return index < 0 ? [] : pending.splice(index, 1);
        });
        view._startingPrompt = selected.length ? { seqs: selected.map(prompt => prompt.seq), text: selected.map(prompt => prompt.text).join("\n\n") } : null;
      }
      break;
    }
    case "control.message.updated":
      if (p.cancelled) {
        if (view.queuedPrompts) {
          view.queuedPrompts = p.queuedJobId
            ? view.queuedPrompts.filter((prompt) => prompt.jobId !== p.queuedJobId)
            : view.queuedPrompts.filter((prompt) => prompt.mode === "steer");
        }
        text = null;
      } else if (p.queued && p.accepted) {
        view.queuedPrompts ??= [];
        view.queuedPrompts.push({ seq: String(event.seq), text: p.message, ...(p.queuedJobId ? { jobId: p.queuedJobId } : {}) });
        text = null;
      } else if (p.mode === "steer" && p.pending) {
        view.queuedPrompts ??= [];
        view.queuedPrompts.push({ seq: String(event.seq), mode: "steer", text: p.message,
          ...(identity.messageId ? { id: identity.messageId } : {}),
          ...(identity.turnId ? { turnId: identity.turnId } : {}) });
        text = null;
      } else if (p.mode === "steer" && p.consumed && view.queuedPrompts) {
        view.queuedPrompts = identity.messageId
          ? view.queuedPrompts.filter((prompt) => !(prompt.mode === "steer" && prompt.id === identity.messageId))
          : view.queuedPrompts.filter((prompt) => prompt.mode !== "steer");
      }
      break;
    case "command.started": {
      const command = unwrapCommand(p.command);
      Object.assign(state, { command, commandKnown: p.commandKnown !== false, cwd: p.cwd, turnId: identity.turnId });
      const active = view.activeCommands.find((entry) => entry._key === key);
      if (active) Object.assign(active, { command, cwd: p.cwd ?? active.cwd });
      else view.activeCommands.push({ itemId: identity.toolCallId, command, cwd: p.cwd, startedAt: event.occurredAt, _key: key,
        ...(child ? { agentThreadId: event.agent.id } : {}) });
      tailKey = key;
      break;
    }
    case "command.output.delta":
      if (!state.outputPreviewTruncated) {
        state.output = `${String(state.output ?? "").slice(0, 242)}${String(p.delta ?? "").slice(0, 242)}`.slice(0, 242);
        // The breaks stay so the renderer can give each output line a row, but a
        // carriage return does not: left in, it pulls the cursor back to the
        // start of the row it is drawn on.
        const characters = [...state.output.replace(/\r\n?/g, "\n")];
        state.outputPreviewTruncated = characters.length > 120;
        state.outputPreview = state.outputPreviewTruncated ? `${characters.slice(0, 119).join("")}…` : characters.join("");
      }
      text = `$ ${state.command ?? ""}`;
      tailKey = key;
      break;
    case "command.completed": {
      view.activeCommands = view.activeCommands.filter((command) => command._key !== key);
      const completed = unwrapCommand(p.command);
      text = `$ ${p.commandKnown !== false && completed ? completed : state?.command ?? completed}`;
      // Output that never streamed as deltas arrives whole at completion.
      if (state && !state.outputPreview && p.outputText) {
        state.outputPreview = preview(String(p.outputText).replace(/\r\n?/g, "\n"), 120, true);
      }
      tailKey = key;
      break;
    }
    case "tool.started": case "tool.updated": case "tool.completed":
      tailKey = key;
      break;
    case "tool.progress":
      // Older ACP segments repeat the shell title as progress. The command
      // lifecycle already owns its row; MCP tool progress remains visible.
      if (state?.command != null) text = null;
      break;
    case "message.delta": {
      if (p.role === "user") { text = null; break; }
      const delta = blockText(p.block);
      state.text = (state.text ?? "") + delta;
      if (!child) view.lastMessage = { kind: "assistant", text: state.text, at: event.occurredAt };
      // An agent that writes, runs a tool, then writes again is not revising
      // what it already said. Carrying one row to the end would drag the
      // earlier half down past the tool it preceded, and do it again on every
      // resumption; so writing that resumes opens a row of its own and the
      // rows already drawn stay where they were.
      if (state.tailSeq && view.tail.at(-1)?.seq !== state.tailSeq) {
        state.shown = state.text.length - delta.length;
        state.tailSeq = null;
      }
      text = preview(`assistant: ${state.text.slice(state.shown ?? 0)}`, 300, true);
      if (!child) whole = state.text.slice(state.shown ?? 0);
      tailKey = key;
      break;
    }
    case "reasoning.summary.delta":
      state.summary ??= [];
      state.summary[p.summaryIndex ?? 0] = (state.summary[p.summaryIndex ?? 0] ?? "") + (p.delta ?? "");
      if (!child) view.lastMessage = { kind: "reasoning", text: state.summary.join("\n"), at: event.occurredAt };
      text = state.summary.join("\n").trim() ? `reasoning: ${state.summary.join("\n")}` : null;
      tailKey = key;
      break;
    case "message.completed": case "reasoning.completed": {
      if (p.message.role === "user") { text = null; break; }
      const body = p.message.text ?? p.message.content.map(blockText).join("");
      if (!child) view.lastMessage = { kind: event.type === "message.completed" ? "assistant" : "reasoning", text: body, at: event.occurredAt };
      if (state && event.type === "message.completed") {
        if (state.tailSeq && view.tail.at(-1)?.seq !== state.tailSeq) {
          state.shown = (state.text ?? "").length;
          state.tailSeq = null;
        }
        // Only a body that continues what was streamed can be cut at the
        // offset already drawn; a final text that rewrites the stream is shown
        // whole, since none of it has appeared yet.
        const streamed = state.text ?? "";
        const segment = body.startsWith(streamed) ? body.slice(Math.min(state.shown ?? 0, body.length)) : body;
        text = segment.trim() ? preview(`assistant: ${segment}`, 300, true) : null;
        if (!child && text != null) whole = segment;
      }
      tailKey = key;
      break;
    }
    // The start claims the row the rest of the change is drawn in: without its
    // key the completion had none to replace and drew a second row for the same
    // file. It writes no file list, though -- what a tool has begun is not a
    // change the pane reports as one.
    case "fileChange.started": tailKey = key; break;
    case "fileChange.completed": case "fileChange.patch.updated":
      for (const file of p.files ?? []) {
        const value = { path: file.path, kind: file.kind, additions: file.additions, deletions: file.deletions };
        const index = view.files.findIndex((entry) => entry.path === file.path);
        if (index < 0) view.files.push(value);
        else view.files[index] = value;
      }
      tailKey = key;
      break;
    case "plan.updated":
      // The plan is the shape of the work, not a thing that happened: it sits
      // at the foot of the pane where the reader can always see it, so the
      // view carries it and the trace does not. Appended as a row, every
      // redraw put another copy of the whole checklist in the trace.
      view.plan = { entries: p.entries ?? [], markdown: p.markdown ?? null, uri: p.uri ?? null };
      text = null;
      break;
    case "usage.updated": {
      const total = p.usage;
      // Context is the latest native snapshot, independent of accumulated
      // tokens. ACP can report it without any input/output token counters.
      if (!child) for (const field of ["contextUsed", "contextSize"]) {
        if (typeof total?.[field] === "number") view.usage[field] = total[field];
      }
      if (!total || total.inputTokens == null || total.outputTokens == null) {
        view.usage.complete = false;
        if (round) round.usage.complete = false;
        break;
      }
      const usageKey = identity.sessionId ?? "unknown";
      const prior = view._usage[usageKey];
      const fields = ["inputTokens", "outputTokens", "cachedInputTokens"];
      const first = prior ?? Object.fromEntries(fields.map((field) => [field, view._resumed ? total.baselineTokens?.[field] ?? total[field] ?? 0 : 0]));
      for (const field of fields) {
        const increment = (total[field] ?? 0) - (first[field] ?? 0);
        if (increment < 0) view.usage.complete = false;
        const added = Math.max(0, increment);
        view.usage[field] += added;
        if (round) round.usage[field] += added;
      }
      view.usage.complete &&= total.complete !== false;
      if (round) round.usage.complete &&= total.complete !== false;
      view._usage[usageKey] = total;
      break;
    }
    case "question.opened": {
      if (child) break;
      const openedAt = p.openedAt ?? event.occurredAt;
      const expires = p.expiresAt === undefined ? Date.parse(openedAt) + DEFAULT_INPUT_TIMEOUT_MS
        : p.expiresAt === null ? NaN : Date.parse(p.expiresAt);
      view.pendingQuestion = { requestId: String(p.requestId), text: p.message, openedAt,
        expiresAt: Number.isFinite(expires) ? new Date(expires).toISOString() : null };
      view.status = "waiting-for-answer";
      if (round) round.status = "waiting-for-answer";
      break;
    }
    case "question.resolved": case "question.closed":
      if (child) break;
      if (view.pendingQuestion?.requestId === String(p.requestId)) {
        view.pendingQuestion = null;
        view.status = "running";
        if (round) round.status = "running";
      }
      break;
    case "mcp.startup.updated": {
      const mcpKey = JSON.stringify([identity.sessionId, "mcp", p.name ?? ""]);
      if (p.status === "ready") {
        const prior = view._items[mcpKey]?.tailSeq;
        if (prior) view.tail = view.tail.filter((entry) => entry.seq !== prior);
        delete view._items[mcpKey];
        text = null;
      } else {
        tailKey = mcpKey;
      }
      break;
    }
    case "model.rerouted":
      if (!child && trimmed(p.toModel)) view.model = trimmed(p.toModel);
      break;
    case "history.retention.changed": case "history.continuity.lost": case "history.recording.failed":
      view.history.continuity = "partial";
      break;
  }
  if (child) {
    view.subAgents ??= [];
    let agent = view.subAgents.find((entry) => entry.threadId === event.agent.id);
    if (!agent) {
      agent = { threadId: event.agent.id, path: event.agent.path, status: "started", startedAt: event.occurredAt, endedAt: null, startedSeq: String(event.seq) };
      view.subAgents.push(agent);
    }
    // A sub-agent's summary is one line, so the output a command row now carries
    // beside it is folded back in here: it is the part that says how it went.
    if (!agent.endedAt && text && /^(command|message|reasoning|source|tool|mcp|model)\./.test(event.type)) {
      const trailing = event.type.startsWith("command.") && key ? view._items[key]?.outputPreview : null;
      agent.lastActivity = preview(trailing ? `${text}\n${trailing}` : text, 300);
    }
    if (!agent.endedAt && event.type === "turn.completed" && p.status === "failed") {
      agent.status = "failed";
      agent.endedAt = event.occurredAt;
      if (p.reason?.message) agent.lastActivity = preview(p.reason.message, 300);
    }
  }
  // A model that sends no reasoning summary thinks without writing a row: eight
  // reasoning items in a row ran nearly five minutes and the pane looked
  // stalled. The stretch runs from the first of them to the next row the agent
  // writes, or to the end of its turn.
  if (!child) {
    if (p.tool?.name === "contextCompaction") {
      if (event.type === "tool.started" && !terminal(view.status)) view.compactingSince ??= event.occurredAt;
      else if (event.type === "tool.completed") view.compactingSince = null;
    }
    if (["turn.completed", "job.completed", "job.failed", "job.cancelled"].includes(event.type)) view.compactingSince = null;
    if (event.type === "reasoning.started" || event.type === "reasoning.text.delta" || event.type === "reasoning.summary.delta") {
      view.thinkingSince ??= event.occurredAt;
    }
    else if ((text != null && !event.type.startsWith("reasoning.") && event.type !== "agent.activity")
      || ["turn.completed", "job.completed", "job.failed", "job.cancelled"].includes(event.type)) view.thinkingSince = null;
  }
  updateTail(view, event, text, tailKey, whole);
  if (key && event.type.endsWith(".completed")) delete view._items[key];
  if (["job.completed", "job.failed", "job.cancelled"].includes(event.type)) view._items = {};
  return view;
}
