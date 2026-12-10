import { createCanonicalEvent } from "../executor-events.mjs";

const TERMINAL_TOOL_STATUSES = new Set(["completed", "failed"]);

function contentBlock(block) {
  if (!block || typeof block !== "object") return { type: "unknown", value: block };
  if (["text", "image", "audio", "resource_link", "resource"].includes(block.type)) return structuredClone(block);
  return { type: "unknown", value: structuredClone(block) };
}

function textFor(blocks) {
  const text = blocks.filter((block) => block.type === "text").map((block) => block.text).join("");
  return text || null;
}

// An agent that puts no id on its messages has everything it says in a turn
// arrive as one, the notes between its tool calls run together with the reply.
// The reply is what it says last.
function replyIn({ content, breaks = [] }) {
  const edges = [0, ...breaks, content.length];
  return edges.slice(1).map((end, index) => content.slice(edges[index], end))
    .findLast((blocks) => blocks.some((block) => block.type !== "text" || block.text.trim())) ?? content;
}

function fileChangeFromDiff(diff) {
  const kind = diff.oldText == null ? "add" : diff.newText === "" ? "delete" : "update";
  return { path: diff.path, kind, additions: null, deletions: null, oldText: diff.oldText ?? null, newText: diff.newText };
}

// A diff with neither old nor new text changes nothing, and a tool that sends
// one is not editing a file: Qoder declares its task list as an "edit" whose
// diff is empty and whose path is the word "file", which drew a phantom file
// change for every task it created. Its locations are no better, so a tool
// that sent diffs and none of them changed anything keeps nothing.
function toolFiles(tool) {
  // Whether this tool touches files was settled when it was created. Its
  // completion replaces the diffs with a result, and without the decision the
  // locations fallback below would find the phantom path again and report a
  // file change on the way out that was refused on the way in.
  if (tool._files === false) return [];
  const diffs = (tool.content ?? []).filter((entry) => entry.type === "diff");
  const files = diffs.filter((entry) => (entry.oldText ?? "") !== "" || (entry.newText ?? "") !== "").map(fileChangeFromDiff);
  if (!files.length && !diffs.length && ["edit", "delete", "move"].includes(tool.kind)) {
    for (const location of tool.locations ?? []) files.push({ path: location.path, kind: tool.kind,
      additions: null, deletions: null });
  }
  return files;
}

// ACP carries a vendor's own tool name in `_meta`; the pane drops the name a
// row is prefixed with, so the name joins the title or the reader is left with
// the agent's generic wording ("Edit file" for a task it created).
function vendorTool(tool) {
  for (const value of Object.values(tool._meta ?? {})) {
    if (value && typeof value === "object" && typeof value.toolName === "string") return value.toolName;
  }
  return null;
}

// A sub-agent reports back in full -- three thousand characters of Markdown, a
// table and a console dump in the two measured here -- and its line has room
// for the sentence that answers the ask. Headings, table rows, rules and
// anything inside a fence are not that sentence.
function headline(text) {
  let fenced = false;
  for (const raw of String(text).split("\n")) {
    const line = raw.trim();
    if (line.startsWith("```")) { fenced = !fenced; continue; }
    if (fenced || !line || /^#{1,6}\s/.test(line) || /^[|>]/.test(line) || /^[-*_]{3,}$/.test(line)) continue;
    return line;
  }
  return null;
}

function toolContent(tool) {
  return (tool.content ?? []).flatMap((entry) => entry.type === "content" ? [contentBlock(entry.content)] : []);
}

const PLACEHOLDER_EXECUTE_TITLES = new Set(["bash", "sh", "zsh", "shell", "terminal", "execute", "run_command"]);

function commandText(tool) {
  if (typeof tool.rawInput?.command === "string") return tool.rawInput.command;
  return tool.title ?? "";
}

function commandKnownFor(tool) {
  if (typeof tool.rawInput?.command === "string" && tool.rawInput.command.trim()) return true;
  const title = typeof tool.title === "string" ? tool.title.trim() : "";
  return Boolean(title && title !== String(tool.toolCallId) && !PLACEHOLDER_EXECUTE_TITLES.has(title.toLowerCase()));
}

function commandCwd(tool) {
  if (typeof tool.rawInput?.cwd === "string") return tool.rawInput.cwd;
  if (typeof tool._cwd === "string") return tool._cwd;
  return typeof tool._meta?.terminal_info?.cwd === "string" ? tool._meta.terminal_info.cwd : null;
}

// A tool's arguments are what the call is about, and ACP sends them as a bag
// of names. The keys below are tried in order, from what the call is for to
// where it happens, so a search says what it looked for and a read says which
// file rather than both saying "/repo". DSH's own pane reads its arguments in
// this order, which is why it is this one; a command is its own row above and
// is not looked for here.
const DETAIL_KEYS = ["title", "description", "objective", "task", "task_name", "name", "question",
  "prompt", "message", "queries", "query", "pattern", "url", "uri",
  "file_path", "path", "target", "action"];
// A row is a line to read, not a place to spill an argument; DSH itself caps
// the detail it shows at this much.
const DETAIL_MAX = 160;

// The argument that describes a call the title left unsaid, if one does.
function argumentDetail(tool, title) {
  const input = tool.rawInput;
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  for (const key of DETAIL_KEYS) {
    if (typeof input[key] !== "string") continue;
    const detail = input[key].replace(/\s+/gu, " ").trim();
    // A title that already carries the value would otherwise repeat it.
    if (!detail || (title && title.includes(detail))) continue;
    return detail.length > DETAIL_MAX ? `${detail.slice(0, DETAIL_MAX - 1)}…` : detail;
  }
  return null;
}

const SWARM_TOOLS = new Set(["swarm", "post_message", "read_board", "swarm_wait"]);

function compactText(value, limit = DETAIL_MAX) {
  if (typeof value !== "string") return "";
  const text = value.replace(/\s+/gu, " ").trim();
  if (!text) return "";
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

function swarmAddedMembers(input) {
  const base = typeof input?.name === "string" ? input.name.trim() : "";
  if (!base) return [];
  const shared = compactText(input.brief);
  const model = typeof input.model === "string" && input.model.trim() ? `[${input.model.trim()}] ` : "";
  if (Array.isArray(input.tasks) && input.tasks.length) {
    return input.tasks.map((task, index) => ({
      name: `${base}-${index + 1}`,
      detail: compactText(`${model}${typeof task === "string" && task.trim() ? task : shared}`, 200) || null
    }));
  }
  if (Number.isInteger(input.n) && input.n > 1) {
    return Array.from({ length: input.n }, (_, index) => ({
      name: `${base}-${index + 1}`,
      detail: compactText(`${model}${shared}`, 200) || null
    }));
  }
  return [{ name: base, detail: compactText(`${model}${shared}`, 200) || null }];
}

function swarmToolTitle(name, input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  if (name === "swarm") {
    const action = typeof input.action === "string" ? input.action.trim() : "";
    if (action === "title") {
      const title = compactText(input.title);
      return title ? `Swarm title: ${title}` : null;
    }
    if (action === "add") {
      const base = typeof input.name === "string" ? input.name.trim() : "";
      if (!base) return null;
      const count = Array.isArray(input.tasks) && input.tasks.length ? input.tasks.length
        : Number.isInteger(input.n) && input.n > 1 ? input.n : 0;
      const target = count > 0 ? `${base}-1..${count}` : base;
      const model = typeof input.model === "string" && input.model.trim() ? ` (${input.model.trim()})` : "";
      const brief = compactText(input.brief, 100);
      return `Swarm add ${target}${model}${brief ? `: ${brief}` : ""}`;
    }
    if (action === "kill") {
      const target = typeof input.name === "string" ? input.name.trim() : "";
      return target ? `Swarm kill ${target}` : null;
    }
    if (action === "model") {
      const target = typeof input.name === "string" && input.name.trim() ? input.name.trim() : "coordinator";
      const model = typeof input.model === "string" && input.model.trim() ? ` → ${input.model.trim()}` : "";
      return `Swarm model ${target}${model}`;
    }
    if (action === "status") return "Swarm status";
    if (action === "models") return "Swarm models";
    if (action === "channel") {
      const detail = [input.op, input.channel, input.name].filter((part) => typeof part === "string" && part.trim()).join(" ");
      return detail ? `Swarm channel ${detail}` : "Swarm channel";
    }
    return null;
  }
  if (name === "post_message") {
    const text = compactText(input.text);
    if (!text) return null;
    const channel = typeof input.channel === "string" && input.channel.trim() ? ` #${input.channel.trim()}` : "";
    return `Post${channel}: ${text}`;
  }
  if (name === "read_board") {
    const channel = typeof input.channel === "string" && input.channel.trim() ? ` (#${input.channel.trim()})` : "";
    if (input.status === true) return `Read board status${channel}`;
    if (input.since != null) return `Read board since #${input.since}${channel}`;
    return `Read board${channel}`;
  }
  if (name === "swarm_wait") {
    return input.since != null ? `Wait on board after #${input.since}` : "Wait on board";
  }
  return null;
}

function manageTaskTitle(input) {
  if (!input || typeof input !== "object") return null;
  if (input.Action === "list") return "List background tasks";
  const task = typeof input.TaskId === "string" ? input.TaskId.trim().split("/").at(-1) : "";
  if (!task) return null;
  if (input.Action === "status") return `Check background ${task}`;
  if (input.Action === "kill") return `Stop background ${task}`;
  if (input.Action === "send_input") return `Send input to background ${task}`;
  return null;
}

function titleIncludesPath(title, filePath) {
  if (!title || !filePath) return false;
  const normalized = filePath.replace(/\\/g, "/");
  if (title.includes(filePath) || title.includes(normalized)) return true;
  return title.split(/\s+/u).some((token) => token.length > 0 && normalized.endsWith(`/${token.replace(/\\/g, "/")}`));
}

// A shell tool arrives titled with the agent's own word for it -- DSH sends
// "bash" -- and the command it runs in rawInput. A row that shows the title
// alone says only "bash"; the command joins it the way a Codex command row
// carries the command it ran. A call that never had a title of its own has
// only its id there, which names nothing to a reader, so the command stands
// in its place.
function toolTitle(tool) {
  const title = vendorTool(tool) && tool._files === false && ["edit", "delete", "move"].includes(tool.kind)
    ? vendorTool(tool)
    : tool.title ?? tool.name ?? vendorTool(tool);
  // Antigravity's view_file title names only the tool; its input carries the
  // file and requested range. Keep the range in the agent's own line numbers.
  const input = tool.rawInput;
  const resolvedName = toolName(tool);
  if (resolvedName === "manage_task") return manageTaskTitle(input) ?? title ?? String(tool.toolCallId);
  if (SWARM_TOOLS.has(resolvedName)) return swarmToolTitle(resolvedName, input) ?? title ?? String(tool.toolCallId);
  if (tool.kind === "read" && typeof input?.file_path === "string" && input.file_path) {
    const range = Number.isInteger(input.start_line) && Number.isInteger(input.end_line)
      ? ` (lines ${input.start_line}–${input.end_line})` : "";
    if (titleIncludesPath(title, input.file_path)) return `${title}${range}`;
    return `${title ?? String(tool.toolCallId)}: ${input.file_path}${range}`;
  }
  const command = typeof tool.rawInput?.command === "string" ? tool.rawInput.command.trim() : "";
  if (command) {
    const named = title && title !== String(tool.toolCallId) ? title : null;
    return named ? `${named}: ${command}` : command;
  }
  // A title that is only the tool's own name -- "read", "grep" -- said nothing
  // about what the call was given, and the row read as a bullet and a word. A
  // title that says more than the name is the agent's own wording and keeps it.
  const detail = title && title === toolName(tool) ? argumentDetail(tool, title) : null;
  if (!detail) return title ?? String(tool.toolCallId);
  return `${title}: ${detail}`;
}

// What the pane files a call under. ACP sends no name, and a vendor that
// titles the call with the tool's own name ("read", "bash") is saying what the
// call is, not what it did with its input. The fold above the rows counts them
// by this name, so a title-only vendor had every call of a run counted as one
// more generic tool: a run of reads and searches read "called 6 tools".
function toolName(tool) {
  const named = tool.name ?? vendorTool(tool);
  if (named) return named;
  const title = typeof tool.title === "string" ? tool.title.trim() : "";
  // A title that is only the call's id names nothing a reader would recognize.
  return title && !/\s/u.test(title) && title !== String(tool.toolCallId) ? title : null;
}

function toolSnapshot(tool) {
  return {
    toolCallId: String(tool.toolCallId),
    name: toolName(tool),
    // The pane counts a run of work by the name and strips it from the row it
    // prefixes, so a title that already says what the tool did ("Read
    // …/register.ts") must not repeat the name. A title worth having over the
    // name is one that corrects it: a tool that calls itself an edit and
    // changes no file is Qoder's task list, and "Edit file" is not what it did.
    title: toolTitle(tool),
    kind: tool.kind ?? "other",
    status: tool.status ?? "pending",
    content: toolContent(tool),
    files: toolFiles(tool),
    rawInput: tool.rawInput,
    rawOutput: tool.rawOutput,
    error: tool.status === "failed" ? { message: String(tool.rawOutput?.message ?? tool.rawOutput ?? "Tool failed") } : null
  };
}

function commandPayload(tool) {
  const output = toolContent(tool);
  const exitCode = typeof tool.rawOutput?.exitCode === "number" ? tool.rawOutput.exitCode
    : typeof tool._meta?.terminal_exit?.exit_code === "number" ? tool._meta.terminal_exit.exit_code : null;
  return {
    command: commandText(tool),
    commandKnown: commandKnownFor(tool),
    cwd: commandCwd(tool),
    status: tool.status === "failed" ? "failed" : "completed",
    exitCode,
    signal: typeof tool.rawOutput?.signal === "string" ? tool.rawOutput.signal : null,
    durationMs: typeof tool.rawOutput?.durationMs === "number" ? tool.rawOutput.durationMs : null,
    output,
    outputText: textFor(output)
  };
}

const AGY_512K_MODEL = /^(?:gemini-4-(?:neon|carbon)|gemini-pro-orchestrator)|(?:gemini 4 (?:neon|carbon)|orchestrator)/i;

function effectiveContextSize(size, model) {
  if (typeof size !== "number") return null;
  if (size >= 1048576 && model && AGY_512K_MODEL.test(model)) return 524288;
  return size;
}

function usagePayload(update, complete = false, model = null) {
  return {
    inputTokens: complete ? update.inputTokens ?? null : null,
    outputTokens: complete ? update.outputTokens ?? null : null,
    cachedInputTokens: complete ? update.cachedReadTokens ?? null : null,
    thoughtTokens: complete ? update.thoughtTokens ?? null : null,
    totalTokens: complete ? update.totalTokens ?? null : null,
    contextUsed: complete ? null : update.used ?? null,
    contextSize: complete ? null : effectiveContextSize(update.size, model),
    cost: update.cost ? { amount: update.cost.amount, currency: update.cost.currency } : null,
    basis: complete ? "turn" : "context",
    complete
  };
}

function terminalReason(stopReason, interrupting) {
  const code = stopReason === "cancelled" && interrupting ? "interrupted" : stopReason;
  return { code, backendCode: stopReason, message: stopReason === "end_turn" ? null : stopReason, retryable:
    ["max_tokens", "max_turn_requests", "interrupted"].includes(code) };
}

function terminalStatus(stopReason, interrupting) {
  if (stopReason === "end_turn") return "completed";
  if (stopReason === "cancelled") return interrupting ? "interrupted" : "cancelled";
  return "failed";
}

function planEntries(entries = []) {
  return entries.map((entry) => ({ content: entry.content ?? "", priority: entry.priority ?? "unknown",
    status: entry.status ?? "unknown" }));
}

export class AcpEventAdapter {
  constructor(record, options = {}) {
    this.record = record;
    this.receiveTime = options.receiveTime ?? (() => new Date());
    this.job = options.job;
    // claude-agent-acp streams a tool's arguments after the tool_call that opens it.
    this.streamedToolInput = options.streamedToolInput === true;
    this.sessionId = null;
    this.model = options.model ?? null;
    this.turnId = null;
    this.messages = new Map();
    this.currentMessages = new Map();
    this.tools = new Map();
    this.plan = null;
    this.planWritten = null;
    this.subagent = null;
    this.swarmMembers = new Set();
    this.speaker = 0;
  }

  bindSession(sessionId, model) {
    this.sessionId = sessionId;
    if (model !== undefined) this.model = model;
  }

  startTurn(turnId, prompt) {
    this.turnId = turnId;
    this.messages.clear();
    this.currentMessages.clear();
    this.tools.clear();
    this.plan = null;
    this.planWritten = null;
    this.subagent = null;
    this.swarmMembers.clear();
    this.speaker = 0;
    return this.emit("turn.started", { ordinal: 0, prompt }, { turnId });
  }

  event(type, payload, identity = {}, raw = null, method = "session/update") {
    const receivedAt = this.receiveTime().toISOString();
    const agent = type === "control.message.updated" ? null : this.subagent;
    return createCanonicalEvent({
      job: this.job,
      executor: "acp",
      type,
      // A sub-agent's own messages and tool calls arrive on the session the
      // parent is using, with nothing on them to say whose they are. The
      // parent is waiting while the call it made runs, so everything between
      // that call's start and its end is the sub-agent's, and the pane folds
      // it into the agent's own line as it does for a Codex sub-agent.
      ...(agent ? { agent } : {}),
      identity: { sessionId: this.sessionId, turnId: this.turnId,
        ...(agent ? { agentId: agent.id } : {}), ...identity },
      occurredAt: receivedAt,
      receivedAt,
      timeBasis: "received",
      payload,
      source: { protocol: "acp", method, raw: raw == null ? null : structuredClone(raw) }
    });
  }

  emit(type, payload, identity = {}, raw = null, method = "session/update") {
    return this.record(this.event(type, payload, identity, raw, method));
  }

  controlMessage(prompt, mode, turnId, queuedJobId, accepted = mode === "steer" ? null : true, cancelled = false, options = {}) {
    const { messageId = null, pending = false, consumed = null } = options;
    return this.emit("control.message.updated", { message: prompt.map((block) => block.text).join("\n"), mode, accepted: cancelled ? false : accepted,
      ...(mode === "steer" ? { sent: true, consumed } : {}),
      ...(pending ? { pending: true } : {}),
      ...(mode === "queued" ? { queued: true } : {}), ...(queuedJobId ? { queuedJobId } : {}), ...(cancelled ? { cancelled: true } : {}) },
      { turnId, ...(messageId ? { messageId } : {}) }, null, cancelled ? "executor/cancel-queued" : mode === "interrupt" ? "executor/interrupt-turn" : mode === "steer" ? "executor/steer" : "executor/queue-turn");
  }

  async flushMessage(role) {
    const messageId = this.currentMessages.get(role);
    if (!messageId) return null;
    const message = this.messages.get(messageId);
    this.currentMessages.delete(role);
    if (!message) return null;
    const completed = { messageId, role, content: structuredClone(message.content), text: textFor(message.content) };
    await this.emit(role === "reasoning" ? "reasoning.completed" : "message.completed", { message: completed },
      { messageId }, null, "session/prompt");
    return completed;
  }

  async startContinuation() {
    await this.flushMessage("assistant");
    await this.flushMessage("reasoning");
    this.speaker += 1;
  }

  async contentUpdate(notification, role) {
    const update = notification.update;
    // An agent that sends no message id has every chunk of a turn fall into
    // one message. Across a sub-agent's window that runs both speakers' words
    // together, and the whole of it is attributed to whoever was speaking when
    // it closed, so each window opens a message of its own.
    const fallback = `${this.turnId}/${role === "reasoning" ? "reasoning" : role}/${this.speaker}`;
    // DSH can share a source id between thoughts and the answer. Canonical ids
    // must distinguish roles, including in the persisted live-view projection.
    const messageId = `${role}:${String(update.messageId ?? fallback)}`;
    const previous = this.currentMessages.get(role);
    if (previous && previous !== messageId) await this.flushMessage(role);
    if (!this.messages.has(messageId)) {
      this.messages.set(messageId, { role, content: [], ...(update.messageId == null ? { breaks: [] } : {}) });
      this.currentMessages.set(role, messageId);
      await this.emit(role === "reasoning" ? "reasoning.started" : "message.started",
        role === "reasoning" ? { summaryIndex: null } : { role }, { messageId }, notification);
    }
    const block = contentBlock(update.content);
    this.messages.get(messageId).content.push(block);
    if (role === "reasoning") {
      await this.emit("reasoning.text.delta", { delta: block.type === "text" ? block.text : "", summaryIndex: null },
        { messageId }, notification);
    } else {
      await this.emit("message.delta", { role, block }, { messageId }, notification);
    }
  }

  mergeTool(update) {
    const previous = this.tools.get(String(update.toolCallId)) ?? { toolCallId: String(update.toolCallId), title: String(update.toolCallId),
      kind: "other", status: "pending", content: [], locations: [] };
    const next = { ...previous };
    for (const key of ["kind", "status", "title", "name", "content", "locations", "rawInput", "rawOutput", "_meta"]) {
      if (Object.hasOwn(update, key) && update[key] !== null) next[key] = structuredClone(update[key]);
    }
    if (typeof update._meta?.terminal_info?.cwd === "string") next._cwd = update._meta.terminal_info.cwd;
    this.tools.set(String(update.toolCallId), next);
    return next;
  }

  async toolUpdate(notification, created) {
    const speaking = this.messages.get(this.currentMessages.get("assistant"));
    const wasTerminal = TERMINAL_TOOL_STATUSES.has(this.tools.get(String(notification.update.toolCallId))?.status);
    const tool = this.mergeTool(notification.update);
    const identity = { toolCallId: String(tool.toolCallId) };
    const terminal = TERMINAL_TOOL_STATUSES.has(tool.status);
    // Split interim progress spoken before a background tool finishes from the final reply after it wakes up.
    if (created || (terminal && !wasTerminal)) speaking?.breaks?.push(speaking.content.length);
    const name = toolName(tool);
    // Swarm wakeups happen inside one ACP turn without message IDs; flush open
    // assistant text before swarm board/management calls so earlier interim
    // messages stay separate from the final delivery.
    if (created && SWARM_TOOLS.has(name) && this.currentMessages.size > 0) {
      await this.startContinuation();
    }
    if (name === "swarm" && ["add", "kill", "model"].includes(tool.rawInput?.action)) {
      const action = tool.rawInput.action;
      if (action === "add" || action === "kill") {
        if (!terminal) return;
        if (tool.status !== "failed") {
          if (action === "add") {
            const members = swarmAddedMembers(tool.rawInput);
            if (members.length) {
              for (const member of members) {
                this.swarmMembers.add(member.name);
                const agentId = `swarm:${member.name}`;
                await this.emit("agent.activity", { agentId, parentAgentId: null, path: `swarm/${member.name}`,
                  status: "started", detail: member.detail }, { agentId }, notification);
              }
              return;
            }
          } else {
            const target = typeof tool.rawInput?.name === "string" ? tool.rawInput.name.trim() : "";
            if (target) {
              const matched = [...this.swarmMembers].filter((member) => member === target || member.startsWith(`${target}-`));
              const names = matched.length ? matched : [target];
              for (const member of names) {
                this.swarmMembers.delete(member);
                const agentId = `swarm:${member}`;
                await this.emit("agent.activity", { agentId, parentAgentId: null, path: `swarm/${member}`,
                  status: "completed", detail: "killed" }, { agentId }, notification);
              }
              return;
            }
          }
        }
      } else {
        const target = typeof tool.rawInput?.name === "string" ? tool.rawInput.name.trim() : "";
        const model = typeof tool.rawInput?.model === "string" ? tool.rawInput.model.trim() : "";
        if (target && model && this.swarmMembers.has(target)) {
          if (!terminal) return;
          if (tool.status !== "failed") {
            const agentId = `swarm:${target}`;
            await this.emit("agent.activity", { agentId, parentAgentId: null, path: `swarm/${target}`,
              status: "interacted", detail: `model → ${model}` }, { agentId }, notification);
            return;
          }
        }
      }
    }
    // A sub-agent is not a tool row. Qoder sends one as a tool call named
    // "Agent" whose input names the agent and what it was asked for, and the
    // row drew the word "Agent" and nothing else; the pane already has a
    // sub-agent of its own to draw, so this one is reported the same way.
    const subagent = typeof tool.rawInput?.subagent_type === "string" ? tool.rawInput.subagent_type : null;
    if (subagent) {
      const status = terminal ? (tool.status === "failed" ? "interrupted" : "completed") : created ? "started" : "interacted";
      // A Codex sub-agent's line says what it is doing now, because its own
      // events arrive; here only this call speaks for it. What the update
      // itself carries is that news -- the merged content is still the input
      // it was created with -- and what it was asked for stands until then.
      const report = created ? null : textFor((notification.update.content ?? [])
        .flatMap((entry) => entry.type === "content" ? [contentBlock(entry.content)] : []));
      const said = report && (headline(report) ?? report);
      // A message open at the boundary would run the sub-agent's words and the
      // parent's into one, and the whole of it would be attributed to whoever
      // was speaking when it closed.
      for (const role of [...this.currentMessages.keys()]) await this.flushMessage(role);
      this.speaker += 1;
      // The announcement is the parent's, so it is sent outside the window it
      // opens and closes.
      if (terminal) this.subagent = null;
      await this.emit("agent.activity", { agentId: String(tool.toolCallId), parentAgentId: null, path: subagent, status,
        detail: said ?? (created && typeof tool.rawInput?.description === "string" ? tool.rawInput.description : null) },
      { agentId: String(tool.toolCallId) }, notification);
      if (created) this.subagent = { id: String(tool.toolCallId), path: subagent };
      return;
    }
    // DSH keeps its task list behind an ordinary tool call and sends no plan
    // update of its own, so the pane's plan -- the checklist it pins at its
    // foot -- never appeared for a DSH task, and every rewrite of the list was
    // a row saying only "todo_write". The list, which each call replaces
    // wholesale, is that plan: the foot carries it, and a row per rewrite
    // would put it in the trace again.
    const todos = Array.isArray(tool.rawInput?.todos) ? tool.rawInput.todos.filter((entry) => entry && typeof entry === "object") : null;
    if (todos?.length) {
      const entries = planEntries(todos);
      const written = JSON.stringify(entries);
      if (written !== this.planWritten) {
        this.planWritten = written;
        this.plan = { entries, markdown: null, uri: null };
        await this.emit("plan.updated", this.plan, identity, notification);
      }
      return;
    }
    if (tool.kind === "execute") {
      const commandKnown = commandKnownFor(tool);
      const command = commandText(tool);
      // A streamed call (claude-agent-acp, pi-acp) opens with a placeholder title
      // and no command yet, and its command follows a moment later, before it
      // runs. Wait for the command instead of showing the placeholder row.
      if (this.streamedToolInput && created && !terminal && !commandKnown) {
        tool._commandKnown = false;
        tool._shown = false;
        return;
      }
      // A call stopped before its command arrived never ran: leave no row.
      if (tool._shown === false && terminal && !commandKnown) return;
      const refined = !created && !terminal && commandKnown && (tool._commandKnown === false || command !== tool._command);
      if (created || refined || (tool._shown === false && terminal)) {
        tool._shown = true;
        tool._commandKnown = commandKnown;
        tool._command = command;
        await this.emit("command.started", { command, commandKnown,
          cwd: commandCwd(tool), startedAt: this.receiveTime().toISOString() }, identity, notification);
      }
      if (terminal) await this.emit("command.completed", commandPayload(tool), identity, notification);
      return;
    }
    // Whether this tool changes files is settled once it carries input or a
    // diff, and kept for its whole life so completion cannot turn a phantom
    // edit (like Qoder's empty-diff task call) into a file change. A streamed
    // tool call that starts empty waits for its arguments before deciding.
    const emptyStart = created && !(tool.content?.length) && !(tool.locations?.length) && !Object.keys(tool.rawInput ?? {}).length;
    const wasFiles = tool._files === true;
    if (!wasFiles && tool._files !== false && (!emptyStart || terminal)) {
      const hasFiles = toolFiles(tool).length > 0;
      if (hasFiles || created || terminal) tool._files = hasFiles;
    }
    if (tool._files && ["edit", "delete", "move"].includes(tool.kind)) {
      const payload = { status: terminal ? (tool.status === "failed" ? "failed" : "completed") : "in_progress", files: toolFiles(tool) };
      const started = created || !wasFiles;
      if (started) await this.emit("fileChange.started", payload, identity, notification);
      if (terminal) await this.emit("fileChange.completed", payload, identity, notification);
      else if (!started) await this.emit("fileChange.patch.updated", payload, identity, notification);
      return;
    }
    const payload = { tool: toolSnapshot(tool) };
    if (created) await this.emit("tool.started", payload, identity, notification);
    if (terminal) await this.emit("tool.completed", payload, identity, notification);
    else if (!created) await this.emit("tool.updated", payload, identity, notification);
  }

  async accept(notification) {
    if (!notification || notification.sessionId !== this.sessionId) return false;
    const update = notification.update ?? {};
    switch (update.sessionUpdate) {
      case "user_message_chunk": await this.contentUpdate(notification, "user"); break;
      case "agent_message_chunk": await this.contentUpdate(notification, "assistant"); break;
      case "agent_thought_chunk": await this.contentUpdate(notification, "reasoning"); break;
      case "tool_call": await this.toolUpdate(notification, true); break;
      case "tool_call_update": await this.toolUpdate(notification, false); break;
      case "plan":
        this.plan = { entries: planEntries(update.entries), markdown: null, uri: null };
        await this.emit("plan.started", { entries: this.plan.entries }, {}, notification);
        await this.emit("plan.updated", this.plan, {}, notification);
        break;
      case "plan_update": {
        const plan = update.plan ?? {};
        this.plan = plan.type === "items" ? { entries: planEntries(plan.entries), markdown: null, uri: null }
          : plan.type === "markdown" ? { entries: [], markdown: plan.content ?? null, uri: null }
            : { entries: [], markdown: null, uri: plan.uri ?? null };
        await this.emit("plan.updated", this.plan, {}, notification);
        break;
      }
      case "plan_removed":
        this.plan = { entries: [], markdown: null, uri: null };
        await this.emit("plan.updated", this.plan, {}, notification);
        break;
      case "usage_update": await this.emit("usage.updated", { usage: usagePayload(update, false, this.model) }, {}, notification); break;
      case "config_option_update": {
        const opt = (update.configOptions ?? []).find((item) => item?.type === "select" && (item.id === "model" || item.category === "model"));
        if (opt?.currentValue) this.model = String(opt.currentValue);
        await this.emit("source.unknown", { method: `session/update:${update.sessionUpdate ?? "unknown"}`, data: structuredClone(update) }, {}, notification);
        break;
      }
      case "available_commands_update":
      case "current_mode_update":
      case "session_info_update":
      case "compaction_update":
      case "compaction_summary_chunk":
      default:
        await this.emit("source.unknown", { method: `session/update:${update.sessionUpdate ?? "unknown"}`, data: structuredClone(update) }, {}, notification);
        break;
    }
    return true;
  }

  async completeTurn(response, options = {}) {
    await this.flushMessage("user");
    await this.flushMessage("reasoning");
    await this.flushMessage("assistant");
    if (this.plan) await this.emit("plan.completed", { entries: this.plan.entries }, {}, null, "session/prompt");
    const status = terminalStatus(response.stopReason, options.interrupting);
    if (this.swarmMembers.size > 0) {
      const memberStatus = status === "completed" ? "completed" : "interrupted";
      for (const member of [...this.swarmMembers]) {
        const agentId = `swarm:${member}`;
        await this.emit("agent.activity", { agentId, parentAgentId: null, path: `swarm/${member}`,
          status: memberStatus, detail: null }, { agentId }, null, "session/prompt");
      }
      this.swarmMembers.clear();
    }
    const finalMessages = [...this.messages.entries()].map(([messageId, message]) => {
      const content = structuredClone(replyIn(message));
      return { messageId, role: message.role, content, text: textFor(content) };
    });
    if (status === "completed" && options.lastPushedAssistantId) {
      const lastAssistant = finalMessages.findLast((message) => message.role === "assistant");
      if (lastAssistant && lastAssistant.messageId === options.lastPushedAssistantId && lastAssistant.text) {
        const note = "steer 后 agy 没有新的回复；以下是接手前已推送过的回复\n\n";
        lastAssistant.text = `${note}${lastAssistant.text}`;
        lastAssistant.content = [{ type: "text", text: note }, ...lastAssistant.content];
      }
    }
    const usage = response.usage ? usagePayload(response.usage, true) : null;
    const terminal = { turnId: this.turnId, sessionId: this.sessionId,
      status,
      reason: terminalReason(response.stopReason, options.interrupting), finalMessages, usage };
    if (usage) await this.emit("usage.updated", { usage }, {}, response, "session/prompt");
    await this.emit("turn.completed", { status: terminal.status, reason: terminal.reason, finalMessages, usage }, {}, response, "session/prompt");
    return terminal;
  }

  async completeJob(terminal) {
    const status = terminal.status === "interrupted" ? "failed" : terminal.status;
    const type = status === "completed" ? "job.completed" : status === "cancelled" ? "job.cancelled" : "job.failed";
    const completedAt = this.receiveTime().toISOString();
    await this.emit(type, { status, reason: terminal.reason, completedAt, finalMessages: terminal.finalMessages,
      error: status === "completed" ? null : { message: terminal.reason.message ?? terminal.reason.code } }, {}, null, type);
  }
}

// A titled enum option as the pane holds it: the adapter sends the option's
// own trade-off in `description` (dist/elicitation.js), and the director
// answers from that text alone.
function enumOption(entry) {
  return { value: String(entry.const), label: entry.title ?? String(entry.const),
    ...(entry.description ? { description: entry.description } : {}) };
}

export function normalizeAcpQuestion(params, requestId, receivedAt) {
  const schema = params.requestedSchema ?? params.schema ?? {};
  const required = new Set(schema.required ?? []);
  const fields = Object.entries(schema.properties ?? {}).map(([id, field]) => {
    const options = field.oneOf?.map(enumOption) ??
      field.enum?.map((value) => ({ value: String(value), label: String(value) })) ??
      field.items?.anyOf?.map(enumOption) ??
      field.items?.enum?.map((value) => ({ value: String(value), label: String(value) }));
    return { id, title: field.title ?? null, description: field.description ?? null, required: required.has(id),
      kind: field.type === "array" ? "multi_select" : field.type === "string" && options ? "single_select"
        : ["string", "number", "integer", "boolean"].includes(field.type) ? (field.type === "string" ? "text" : field.type) : "unknown",
      ...(options ? { options } : {}), rawSchema: structuredClone(field) };
  });
  // claude-agent-acp's AskUserQuestion bridge names its question fields
  // `question_<n>` with a `question_<n>_custom` companion (dist/elicitation.js).
  // A form with one question carries that question's text only in `message`
  // and leaves the field's description empty, so the reader would show the
  // short header alone. Other agents' forms keep the wording they send.
  const asked = fields.filter((field) => /^question_\d+$/.test(field.id));
  if (asked.length === 1 && asked[0].description == null && schema.properties?.[`${asked[0].id}_custom`] &&
      typeof params.message === "string" && params.message.trim()) asked[0].description = params.message.trim();
  return { requestId, message: params.message ?? "", mode: params.mode === "form" ? "form" : params.mode === "url" ? "url" : "custom",
    fields, url: params.url ?? null, openedAt: receivedAt, expiresAt: null };
}

export function normalizeAcpPermission(params, requestId, remembered = null) {
  const toolCall = params.toolCall ?? {};
  // DSH's request_permission names only the tool call it is for: what the tool
  // is, and the command it runs, came with the tool event a moment earlier.
  const known = remembered ?? {};
  return { requestId, tool: toolSnapshot({ ...toolCall, toolCallId: toolCall.toolCallId,
    title: toolCall.title ?? known.title, rawInput: toolCall.rawInput ?? known.rawInput }),
    options: (params.options ?? []).map((option) => ({ optionId: String(option.optionId), name: option.name,
      kind: option.kind ?? "unknown" })) };
}
