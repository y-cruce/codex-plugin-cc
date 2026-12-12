import test from "node:test";
import assert from "node:assert/strict";
import { createCanonicalEvent } from "../plugins/codex/scripts/lib/executor-events.mjs";
import { CodexEventAdapter, normalizeCodexEvent as normalizeJobEvent } from "../plugins/codex/scripts/lib/executors/codex-event-adapter.mjs";
import { AcpEventAdapter } from "../plugins/codex/scripts/lib/executors/acp-event-adapter.mjs";
import { renderJobEvent, createLiveView, applyJobEvent, executorView, jobConfig, questionIds } from "../plugins/codex/scripts/lib/job-event-model.mjs";
import { DEFAULT_INPUT_TIMEOUT_MS } from "../plugins/codex/scripts/lib/live-turn-control.mjs";

function harness(job = {}) {
  const metadata = { id: "job-1", streamId: "stream-1", ...job };
  const view = createLiveView(metadata);
  let seq = 0;
  function accept(method, params = {}) {
    const event = normalizeJobEvent({ method, params: { threadId: "thread-1", turnId: "turn-1", ...params }, emittedAtMs: 1000 }, metadata);
    event.seq = String(++seq);
    applyJobEvent(view, event);
    return event;
  }
  return { view, accept };
}

test("a reserved turn remains queued until it starts", () => {
  assert.equal(createLiveView({ id: "job-queued", status: "queued" }).status, "queued");
});

test("queued director messages enter the next turn together and clear the waiting area after restoration", () => {
  const { view, accept } = harness();
  const messages = ["First instruction\nKeep the full body.", "Second instruction", "Second instruction"];
  for (const message of messages) {
    accept("companion/control-message", { message, queued: true, status: "accepted" });
  }
  accept("item/completed", { item: { type: "agentMessage", id: "previous", text: "Previous answer" } });
  assert.deepEqual(view.tail.map(row => row.text), ["assistant: Previous answer"]);
  assert.deepEqual(view.queuedPrompts.map(item => item.text), messages);
  // An interrupt starts a replacement turn before the queued instructions.
  accept("turn/completed", { turn: { id: "turn-1", status: "interrupted" } });
  accept("turn/started", { turn: { id: "replacement" } });
  assert.equal(view.queuedPrompts.length, 3);
  accept("turn/completed", { turn: { id: "replacement", status: "completed" },
    queuedInput: messages.map(text => ({ type: "text", text })), queuedMessages: messages });
  const restored = JSON.parse(JSON.stringify(view));
  const start = accept("turn/started", { turn: { id: "turn-2" } });
  applyJobEvent(restored, start);
  assert.deepEqual(restored.queuedPrompts, view.queuedPrompts);
  assert.deepEqual(view.queuedPrompts, []);
  const batch = `director → queue: ${messages.join("\n\n")}`;
  assert.equal(view.tail.at(-1).text, batch);
  assert.equal(view.tail.at(-1).seq, start.seq);
  accept("item/completed", { item: { type: "agentMessage", id: "next", text: "Next answer" } });
  assert.deepEqual(view.tail.map(row => row.text), ["assistant: Previous answer", batch, "assistant: Next answer"]);
});

test("cancelled control.message.updated removes matching ACP queuedJobId or clears Codex queuedPrompts", () => {
  for (const { label, entries, cancelParams, remaining } of [
    {
      label: "ACP single queuedJobId removal",
      entries: [{ message: "first", queuedJobId: "q-1" }, { message: "second", queuedJobId: "q-2" }],
      cancelParams: { message: "first", queued: true, cancelled: true, queuedJobId: "q-1" },
      remaining: [{ seq: "2", text: "second", jobId: "q-2" }]
    },
    {
      label: "Codex clear all queuedPrompts",
      entries: [{ message: "first" }, { message: "second" }],
      cancelParams: { message: "", queued: true, cancelled: true },
      remaining: []
    }
  ]) {
    const { view, accept } = harness();
    for (const entry of entries) accept("companion/control-message", { ...entry, queued: true, status: "accepted" });
    accept("companion/control-message", cancelParams);
    assert.deepEqual(view.queuedPrompts, remaining, label);
    assert.deepEqual(view.tail, [], label);
  }
});

test("agy pending steer stays in queuedPrompts until consumed, hides reply notification from tail, and clears on terminal", () => {
  const view = createLiveView({ id: "job-1", executor: "acp" }, { recordId: "job-1" });
  let seq = 0;
  const push = (type, payload, identity = {}) => {
    const event = createCanonicalEvent({ job: { id: "job-1" }, executor: "acp", type, identity: { sessionId: "s-1", turnId: "t-1", ...identity }, payload });
    event.seq = String(++seq);
    applyJobEvent(view, event);
    return event;
  };
  push("control.message.updated", { message: "new direction", mode: "steer", accepted: null, sent: true, consumed: null, pending: true }, { messageId: "m-1" });
  assert.deepEqual(view.queuedPrompts, [{ seq: "1", mode: "steer", text: "new direction", id: "m-1", turnId: "t-1" }]);
  assert.equal(view.tail.length, 0);

  push("message.completed", { message: { messageId: "a-1", role: "assistant", content: [{ type: "text", text: "old reply" }], text: "old reply" } }, { messageId: "a-1" });
  const notified = push("director.notified", { notificationId: "steer-reply:a-1", message: "old reply", pendingRequestId: null }, { messageId: "a-1" });
  assert.equal(renderJobEvent(notified), null);
  assert.equal(view.tail.some(row => row.type === "director.notified"), false);

  push("control.message.updated", { message: "new direction", mode: "steer", accepted: true, sent: true, consumed: true }, { messageId: "m-1" });
  assert.deepEqual(view.queuedPrompts, []);
  assert.deepEqual(view.tail.map(row => row.text), ["assistant: old reply", "director → steer: new direction"]);

  push("control.message.updated", { message: "aborted steer", mode: "steer", accepted: null, sent: true, consumed: null, pending: true }, { messageId: "m-2" });
  assert.equal(view.queuedPrompts.length, 1);
  push("job.cancelled", { status: "cancelled", reason: { code: "cancelled", backendCode: "cancelled", message: "cancelled", retryable: false }, completedAt: new Date().toISOString(), finalMessages: [], error: null });
  assert.deepEqual(view.queuedPrompts, []);
});

test("starting a replacement turn clears stale pending steer from the interrupted turn while keeping queued prompts", () => {
  const view = createLiveView({ id: "job-1", executor: "acp" }, { recordId: "job-1" });
  let seq = 0;
  const push = (type, payload, identity = {}) => {
    const event = createCanonicalEvent({ job: { id: "job-1" }, executor: "acp", type, identity: { sessionId: "s-1", ...identity }, payload });
    event.seq = String(++seq);
    applyJobEvent(view, event);
  };
  push("turn.started", { ordinal: 0, prompt: [] }, { turnId: "t-1" });
  push("control.message.updated", { message: "keep queued", mode: "queued", accepted: true, queued: true, queuedJobId: "job-2" }, { turnId: "t-1" });
  push("control.message.updated", { message: "stale steer", mode: "steer", accepted: null, sent: true, consumed: null, pending: true }, { turnId: "t-1", messageId: "m-stale" });
  assert.equal(view.queuedPrompts.length, 2);

  push("turn.completed", { status: "interrupted", reason: { code: "interrupted", backendCode: "cancelled", message: "cancelled", retryable: true }, finalMessages: [], usage: null }, { turnId: "t-1" });
  push("turn.started", { ordinal: 0, prompt: [] }, { turnId: "t-2" });
  assert.deepEqual(view.queuedPrompts, [{ seq: "2", text: "keep queued", jobId: "job-2" }]);
});

test("normalization preserves full source and event identity without modifying it", () => {
  const message = { method: "item/started", params: { threadId: "thread", turnId: "turn", item: { id: "item", type: "commandExecution", command: "x".repeat(500) } }, emittedAtMs: 1000 };
  const event = normalizeJobEvent(message, { id: "job", streamId: "stream" });
  assert.equal(event.type, "command.started");
  assert.equal(event.occurredAt, "1970-01-01T00:00:01.000Z");
  assert.equal(event.jobId, "job");
  assert.equal(event.identity.toolCallId, "item");
  assert.deepEqual(event.source.raw, message);
  assert.equal(renderJobEvent(event), `$ ${"x".repeat(500)}`);
  message.params.item.command = "changed";
  assert.equal(event.source.raw.params.item.command.length, 500);
});

test("message deltas fold into one row, survive snapshot restoration and retain complete text", () => {
  const { view, accept } = harness();
  const first = accept("item/agentMessage/delta", { itemId: "m", delta: "hello\n" });
  assert.equal(renderJobEvent(first), null);
  assert.match(renderJobEvent(first, { verbose: true }), /hello/);
  const restored = JSON.parse(JSON.stringify(view));
  const second = normalizeJobEvent({ method: "item/agentMessage/delta", params: { threadId: "thread-1", turnId: "turn-1", itemId: "m", delta: "world" } }, { id: "job-1", streamId: "stream-1" });
  second.seq = "2";
  applyJobEvent(restored, second);
  assert.equal(restored.tail.length, 1);
  // A message row keeps its paragraphs: the pane draws them as Markdown, and a
  // fold applied here is one the renderer cannot undo.
  assert.equal(restored.tail[0].text, "assistant: hello\nworld");
  assert.equal(restored.lastMessage.text, "hello\nworld");
  assert.equal(restored.history.committedSeq, "2");
});

test("an earlier message keeps its whole text beside the preview once the next one begins", () => {
  const { view, accept } = harness();
  const long = `${"段落".repeat(200)}\n\n- [register.ts:738](/a/b/register.ts)`;
  accept("item/agentMessage/delta", { itemId: "m1", delta: long });
  accept("item/completed", { item: { id: "m1", type: "agentMessage", text: long } });
  accept("item/agentMessage/delta", { itemId: "m2", delta: "next" });
  const [first, second] = view.tail;
  assert.ok(first.text.length < long.length);
  assert.equal(first.body, long);
  assert.equal(second.body, "next");
  assert.equal(view.lastMessage.text, "next");
});

test("writing that resumes opens its own row and leaves the rows already drawn alone", () => {
  const job = { id: "job-acp", executor: "acp", threadId: "session-1" };
  const view = createLiveView(job);
  let seq = 0;
  const accept = (type, identity, payload) => {
    const event = createCanonicalEvent({
      job,
      executor: "acp",
      type,
      identity: { sessionId: "session-1", turnId: "turn-1", ...identity },
      occurredAt: "2026-09-19T00:00:00.000Z",
      receivedAt: "2026-09-19T00:00:00.000Z",
      payload
    });
    event.seq = String(++seq);
    applyJobEvent(view, event);
  };

  accept("message.delta", { messageId: "message-1" }, { role: "assistant", block: { type: "text", text: "working" } });
  accept("message.delta", { messageId: "message-1" }, { role: "assistant", block: { type: "text", text: "..." } });
  assert.deepEqual(view.tail.map((row) => row.type), ["message.delta"]);
  assert.equal(view.tail[0].positionSeq, "1");

  const startedTool = { toolCallId: "tool-1", name: "Read", kind: "other", status: "in_progress", title: "/repo/package.json", content: [], locations: [] };
  accept("tool.started", { toolCallId: "tool-1" }, { tool: startedTool });
  accept("tool.completed", { toolCallId: "tool-1" }, { tool: { ...startedTool, status: "completed" } });
  assert.deepEqual(view.tail.map((row) => row.type), ["message.delta", "tool.completed"]);

  // The text written before the tool ran stays above it, and what the agent
  // writes afterwards arrives as a row of its own carrying only the new part.
  accept("message.delta", { messageId: "message-1" }, { role: "assistant", block: { type: "text", text: " done" } });
  assert.deepEqual(view.tail.map((row) => row.type), ["message.delta", "tool.completed", "message.delta"]);
  assert.equal(view.tail[0].text, "assistant: working...");
  assert.equal(view.tail.at(-1).text, "assistant:  done");
  assert.equal(view.tail.at(-1).positionSeq, "5");
  // The whole message is still what the result and the header report.
  assert.equal(view.lastMessage.text, "working... done");

  accept("message.completed", { messageId: "message-1" }, { message: {
    messageId: "message-1", role: "assistant", content: [{ type: "text", text: "working... done" }], text: "working... done"
  } });
  assert.deepEqual(view.tail.map((row) => row.type), ["message.delta", "tool.completed", "message.completed"]);
  assert.deepEqual(view.tail.map((row) => row.seq), ["2", "4", "6"]);
  assert.equal(view.tail.at(-1).text, "assistant:  done");
  assert.equal(view.lastMessage.text, "working... done");
  assert.ok(view.tail.every((row, index) => index === 0 || BigInt(row.seq) > BigInt(view.tail[index - 1].seq)));
});

test("short Codex messages and command lifecycle keep their compact rows", () => {
  const { view, accept } = harness();
  accept("item/agentMessage/delta", { itemId: "message", delta: "short " });
  accept("item/agentMessage/delta", { itemId: "message", delta: "answer" });
  assert.deepEqual(view.tail.map((row) => row.type), ["message.delta"]);
  assert.equal(view.tail[0].positionSeq, "1");
  accept("item/completed", { item: { type: "agentMessage", id: "message", text: "short answer" } });
  assert.deepEqual(view.tail.map((row) => row.type), ["message.completed"]);

  accept("item/started", { item: { type: "commandExecution", id: "command", command: "pwd", cwd: "/repo" } });
  accept("item/completed", { item: { type: "commandExecution", id: "command", command: "pwd", exitCode: 0 } });
  assert.deepEqual(view.tail.map((row) => row.type), ["message.completed", "command.completed"]);
  // A message that never had to make room keeps the place it was first drawn in.
  assert.deepEqual(view.tail.map((row) => row.positionSeq), ["1", "4"]);
});

test("a command or patch the sandbox declined is not recorded as a success", () => {
  const { view, accept } = harness();
  // app-server reports "declined" for work its sandbox refused; it never ran,
  // so anything but a failure would show a refusal as a completed command.
  // Three separate mappings decide this: commands, patches and other tools.
  assert.equal(accept("item/completed", { item: { type: "commandExecution", id: "c", command: "rm -rf /", status: "declined" } }).payload.status, "failed");
  assert.equal(accept("item/completed", { item: { type: "fileChange", id: "f", status: "declined", changes: [] } }).payload.status, "failed");
  assert.equal(accept("item/completed", { item: { type: "mcpToolCall", id: "t", status: "declined" } }).payload.tool.status, "failed");
  assert.equal(accept("item/completed", { item: { type: "commandExecution", id: "f2", command: "x", status: "failed" } }).payload.status, "failed");
  assert.equal(accept("item/completed", { item: { type: "commandExecution", id: "i", command: "x", status: "interrupted" } }).payload.status, "cancelled");
  assert.equal(accept("item/completed", { item: { type: "commandExecution", id: "ok", command: "x", status: "completed" } }).payload.status, "completed");
  assert.ok(view.tail.length > 0);
});

test("a web search says what it searched for and its empty start draws no row", () => {
  const { view, accept } = harness();
  // A webSearch item carries its target in `action` and names no tool, so a
  // row built from the title alone read as a bare string; the started event
  // has no query at all and drew a bullet with nothing after it.
  // The shape app-server really sends for a search that has not run yet.
  accept("item/started", { item: { type: "webSearch", id: "w1", query: "", action: null } });
  assert.deepEqual(view.tail, []);
  const searches = [
    [{ query: "node esm resolution", action: { type: "search", query: "node esm resolution", queries: null } }, "web search: node esm resolution"],
    [{ query: "a", action: { type: "search", query: "a", queries: ["", ""] } }, "web search: a"],
    [{ query: "https://example.com/docs", action: { type: "openPage", url: "https://example.com/docs" } }, "web open: https://example.com/docs"],
    // The v1 spelling of the same action.
    [{ query: "https://example.com/a", action: { type: "open_page", url: "https://example.com/a" } }, "web open: https://example.com/a"],
    [{ query: "'dependencies'", action: { type: "findInPage", url: "https://example.com/docs", pattern: "dependencies" } }, "web find: dependencies in https://example.com/docs"],
    // Every field of an action is nullable; the item's query still says what
    // was looked for.
    [{ query: "'dependencies'", action: { type: "findInPage", url: "https://example.com/docs", pattern: null } }, "web find: 'dependencies' in https://example.com/docs"]
  ];
  searches.forEach(([item], index) => accept("item/completed", { item: { type: "webSearch", id: `s${index}`, ...item } }));
  assert.deepEqual(view.tail.map((row) => row.text), searches.map(([, expected]) => `webSearch completed: ${expected}`));
});

test("an item that names no tool says what it is doing instead of its id", () => {
  const { view, accept } = harness();
  // These items carry no tool, query, path or text, so the title fell back to
  // the id and a context compaction drew as a bare UUID.
  const items = [
    [{ type: "contextCompaction" }, "Compacting context"],
    [{ type: "sleep", durationMs: 30000 }, "Sleep 30s"],
    [{ type: "hookPrompt", fragments: [{ text: "run the gate", hookRunId: "h" }] }, "hook prompt: run the gate"],
    [{ type: "functionCallOutput", name: "lookup", namespace: "docs", output: "" }, "docs/lookup"],
    [{ type: "enteredReviewMode", review: "Review requested." }, "review: Review requested."],
    [{ type: "imageGeneration", status: "completed", revisedPrompt: "a red fox", result: "" }, "image: a red fox"]
  ];
  items.forEach(([item], index) => accept("item/completed", { item: { id: `01a0f736-${index}`, ...item } }));
  assert.deepEqual(view.tail.map((row) => row.text), items.map(([item, expected]) => `${item.type} completed: ${expected}`));
});

test("context compaction tracks its start until completion or turn termination and stays local to its agent", () => {
  for (const finish of ["item/completed", "turn/completed", "companion/job-completed"]) {
    const { view, accept } = harness();
    const item = { type: "contextCompaction", id: "compact-1" };
    const started = accept("item/started", { item });
    assert.equal(view.compactingSince, started.occurredAt);
    accept("thread/tokenUsage/updated", { tokenUsage: { total: { inputTokens: 42 } } });
    assert.equal(view.compactingSince, started.occurredAt);
    const child = normalizeJobEvent({ method: "item/completed", params: { threadId: "child", turnId: "child-turn", item } },
      { id: "job-1", streamId: "stream-1" }, { id: "child", path: "review" });
    child.seq = String(BigInt(view.history.committedSeq) + 1n);
    applyJobEvent(view, child);
    assert.equal(view.compactingSince, started.occurredAt);
    const completed = normalizeJobEvent({ method: finish, params: {
      threadId: "thread-1", turnId: "turn-1", item, turn: { id: "turn-1", status: "failed" }, job: { status: "cancelled" },
    } }, { id: "job-1", streamId: "stream-1" });
    completed.seq = String(BigInt(view.history.committedSeq) + 1n);
    applyJobEvent(view, completed);
    assert.equal(view.compactingSince, null);
  }
  const { view } = harness();
  const child = normalizeJobEvent({ method: "item/started", params: {
    threadId: "child", turnId: "child-turn", item: { type: "contextCompaction", id: "compact-child" },
  } }, { id: "job-1", streamId: "stream-1" }, { id: "child", path: "review" });
  child.seq = "1";
  applyJobEvent(view, child);
  assert.equal(view.compactingSince ?? null, null);
});

test("a view opens with the brief the job was given, without the note around it", () => {
  // The brief travels in a file and the trace starts at what the agent did, so
  // the pane never showed what it was asked. The worker prepends a fixed note
  // to every brief and marks where the brief begins.
  const brief = "## Goal\nFind the root cause.";
  const noted = `## Who you are working with\nYou were started by a director.\n\n---- Brief ----\n${brief}\n`;
  assert.equal(createLiveView({ id: "job-1", request: { prompt: noted } }).prompt, brief);
  assert.equal(createLiveView({ id: "job-1", request: { prompt: brief } }).prompt, brief);
  assert.equal(createLiveView({ id: "job-1" }).prompt, null);
});

test("a plan is one checklist that updates in place", () => {
  const { view, accept } = harness();
  // Every step that moves redraws the whole plan. Appended, a seven-step plan
  // filled the pane with eight copies of itself and pushed the trace away.
  const plan = (statuses) => ({ plan: statuses.map((status, index) => ({ step: `#${index + 1} step`, status })) });
  accept("turn/plan/updated", plan(["pending", "pending"]));
  accept("turn/plan/updated", plan(["completed", "in_progress"]));
  // The plan lives on the view, where the pane draws it at its foot, and
  // leaves the trace alone: appended as a row, every redraw put another copy
  // of the whole checklist in it.
  assert.deepEqual(view.tail, []);
  assert.deepEqual(view.plan.entries.map((step) => [step.content, step.status]),
    [["#1 step", "completed"], ["#2 step", "in_progress"]]);
});

test("command output updates one item while completion removes active command", () => {
  const { view, accept } = harness();
  accept("item/started", { item: { type: "commandExecution", id: "c", command: "npm test", cwd: "/repo" } });
  accept("item/commandExecution/outputDelta", { itemId: "c", delta: "one\n" });
  accept("item/commandExecution/outputDelta", { itemId: "c", delta: "two" });
  assert.equal(view.activeCommands.length, 1);
  assert.equal(view.tail.length, 1);
  // The command is the row; its output travels beside it, because a heredoc
  // command carries newlines of its own and joined they cannot be told apart.
  assert.equal(view.tail[0].text, "$ npm test");
  assert.equal(view.tail[0].output, "one\ntwo");
  const event = accept("item/completed", { item: { type: "commandExecution", id: "c", command: "npm test", exitCode: 0, aggregatedOutput: "one\ntwo" } });
  assert.equal(view.activeCommands.length, 0);
  assert.equal(view.tail.length, 1);
  assert.match(renderJobEvent(event), /exit 0/);
});

test("summary sections fold, raw reasoning stays off default output", () => {
  const { view, accept } = harness();
  accept("item/reasoning/summaryTextDelta", { itemId: "r", summaryIndex: 0, delta: "First" });
  accept("item/reasoning/summaryPartAdded", { itemId: "r", summaryIndex: 1 });
  accept("item/reasoning/summaryTextDelta", { itemId: "r", summaryIndex: 1, delta: "Second" });
  const raw = accept("item/reasoning/textDelta", { itemId: "r", contentIndex: 0, delta: "raw" });
  assert.equal(renderJobEvent(raw), null);
  assert.equal(view.tail.length, 1);
  const done = accept("item/completed", { item: { id: "r", type: "reasoning", summary: ["First", "Second"], content: ["raw"] } });
  assert.equal(renderJobEvent(done), "reasoning: First ⏎ Second");
  assert.equal(view.lastMessage.text, "First\nSecond");
});

test("patch line statistics distinguish unknown from zero", () => {
  const { view, accept } = harness();
  accept("item/completed", { item: { id: "f", type: "fileChange", status: "completed", changes: [
    { path: "a", kind: { type: "update" }, diff: "--- a\n+++ a\n@@ -1 +1,2 @@\n-old\n+new\n+more" },
    { path: "binary", kind: { type: "add" }, diff: "Binary files differ" }
  ] } });
  assert.deepEqual(view.files, [
    { path: "a", kind: "update", additions: 2, deletions: 1 },
    { path: "binary", kind: "add", additions: null, deletions: null }
  ]);
});

test("a file change keeps one row that its completion redraws in place", () => {
  // The start and the completion of one patch are the same tool call, so the
  // row the start opens is the row the completion finishes in; left without a
  // key, the start drew a row of its own and the completion appended a second
  // one for the same file.
  const job = { id: "job-files", executor: "acp", threadId: "session-1" };
  const view = createLiveView(job);
  let seq = 0;
  const accept = (type, toolCallId, status, files) => {
    const event = createCanonicalEvent({
      job, executor: "acp", type, payload: { status, files },
      identity: { sessionId: "session-1", turnId: "turn-1", toolCallId },
      occurredAt: "2026-09-19T00:00:00.000Z",
      receivedAt: "2026-09-19T00:00:00.000Z"
    });
    event.seq = String(++seq);
    applyJobEvent(view, event);
  };

  const edited = [{ path: "/repo/biz/a.ts", kind: "add", additions: 2, deletions: 0 }];
  accept("fileChange.started", "tool-1", "in_progress", edited);
  assert.deepEqual(view.tail.map((row) => row.text), ["Write(/repo/biz/a.ts) +2 −0"]);
  // A change that has only begun is not yet a file the pane reports.
  assert.deepEqual(view.files, []);
  accept("fileChange.completed", "tool-1", "completed", edited);
  assert.deepEqual(view.tail.map((row) => row.text), ["Write(/repo/biz/a.ts) +2 −0"]);
  assert.equal(view.tail[0].seq, "2");
  assert.equal(view.tail[0].positionSeq, "1");
  assert.deepEqual(view.files, [{ path: "/repo/biz/a.ts", kind: "add", additions: 2, deletions: 0 }]);

  // Another tool's patch is another row, finished or not.
  const rewritten = [{ path: "/repo/b.ts", kind: "update", additions: 1, deletions: 1 }];
  accept("fileChange.started", "tool-2", "in_progress", rewritten);
  accept("fileChange.completed", "tool-2", "failed", rewritten);
  assert.deepEqual(view.tail.map((row) => row.text), [
    "Write(/repo/biz/a.ts) +2 −0",
    "Update(/repo/b.ts) +1 −1 · failed"
  ]);
});

test("usage snapshots add increments rather than cumulative totals across turns", () => {
  const { view, accept } = harness();
  accept("thread/tokenUsage/updated", { tokenUsage: { total: { inputTokens: 20, outputTokens: 5, cachedInputTokens: 3 } } });
  accept("thread/tokenUsage/updated", { tokenUsage: { total: { inputTokens: 20, outputTokens: 5, cachedInputTokens: 3 } } });
  accept("thread/tokenUsage/updated", { turnId: "turn-2", tokenUsage: { total: { inputTokens: 30, outputTokens: 8, cachedInputTokens: 4 } } });
  assert.deepEqual(view.usage, { inputTokens: 30, outputTokens: 8, cachedInputTokens: 4, complete: true });
});

test("resumed usage excludes tokens consumed before this job", () => {
  const { view, accept } = harness({ request: { resumeThreadId: "thread-1" } });
  accept("thread/tokenUsage/updated", { tokenUsage: { total: { inputTokens: 120, outputTokens: 30, cachedInputTokens: 15 },
    last: { inputTokens: 20, outputTokens: 5, cachedInputTokens: 3 } } });
  accept("thread/tokenUsage/updated", { tokenUsage: { total: { inputTokens: 125, outputTokens: 32, cachedInputTokens: 16 },
    last: { inputTokens: 25, outputTokens: 7, cachedInputTokens: 4 } } });
  assert.deepEqual(view.usage, { inputTokens: 25, outputTokens: 7, cachedInputTokens: 4, complete: false });
});

test("native context snapshots use the current context and survive cumulative-only usage", async () => {
  for (const executor of ["codex", "acp"]) {
    const { view, accept } = harness({ executor });
    let seq = 0;
    const adapter = new AcpEventAdapter((event) => {
      event.seq = String(++seq);
      applyJobEvent(view, event);
    }, { job: { id: "job-1" } });
    adapter.bindSession("thread-1");
    const context = async (used) => {
      if (executor === "codex") return accept("thread/tokenUsage/updated", { tokenUsage: {
        total: { inputTokens: 200000, outputTokens: 5000, totalTokens: 205000 },
        last: { inputTokens: used - 100, outputTokens: 100, totalTokens: used }, modelContextWindow: 1000000,
      } });
      return adapter.accept({ sessionId: "thread-1", update: { sessionUpdate: "usage_update", used, size: 1000000 } });
    };
    await context(700000);
    assert.equal(view.usage.contextUsed, 700000, executor);
    assert.equal(view.usage.contextSize, 1000000, executor);
    // Compaction can reduce a context snapshot; this is not a counter.
    await context(20000);
    assert.equal(view.usage.contextUsed, 20000, executor);
    if (executor === "codex") accept("thread/tokenUsage/updated", { tokenUsage: { total: { inputTokens: 200001, outputTokens: 5000 } } });
    else await adapter.completeTurn({ stopReason: "end_turn", usage: { inputTokens: 200001, outputTokens: 5000 } });
    assert.equal(view.usage.contextUsed, 20000, executor);
    assert.equal(view.usage.contextSize, 1000000, executor);
    adapter.subagent = { id: "child", path: "Explore" };
    await adapter.accept({ sessionId: "thread-1", update: { sessionUpdate: "usage_update", used: 1000, size: 10000 } });
    assert.equal(view.usage.contextUsed, 20000, `${executor}: child context belongs to the child`);
    assert.equal(view.usage.contextSize, 1000000, executor);
    adapter.subagent = null;
    await context(0);
    assert.equal(view.usage.contextUsed, 0, executor);
  }
});

test("director controls and delivered answers appear in default output and tail", () => {
  const { view, accept } = harness();
  accept("companion/question", { requestId: 4, questions: [{ question: "Which?" }] });
  assert.equal(view.status, "waiting-for-answer");
  assert.deepEqual(view.pendingQuestion, { requestId: "4", text: "Which?", openedAt: "1970-01-01T00:00:01.000Z", expiresAt: "1970-01-01T00:10:01.000Z" });
  const answer = accept("companion/answer-delivered", { requestId: 4, answers: { source: { answers: ["Use the latest plan.", "Keep the tests."] } } });
  assert.equal(renderJobEvent(answer), "director → answer delivered request=4");
  assert.equal(view.tail.at(-1).answer, "source: Use the latest plan.\nKeep the tests.");
  assert.equal(view.pendingQuestion, null);
  assert.equal(view.status, "running");
  const text = `${"补充背景核对🙂".repeat(50)}\n完整结尾 orderFreightCost`;
  for (const interrupt of [false, true]) {
    const control = accept("companion/control-message", { message: text, interrupt, status: "accepted" });
    const prefix = `director → ${interrupt ? "interrupt" : "steer"}: `;
    assert.equal(control.source.raw.params.message, text);
    assert.equal(renderJobEvent(control), `${prefix}${text.replace(/\n/g, " ⏎ ")}`);
    assert.equal(renderJobEvent(control, { verbose: true, tail: true }), `${prefix}${text}`);
    assert.equal(view.tail.at(-1).text, `${prefix}${text}`);
  }
  const acpAnswer = createCanonicalEvent({ job: { id: "job-1", streamId: "stream-1" }, executor: "acp", type: "question.resolved",
    identity: { sessionId: "thread-1", turnId: "turn-1", requestId: "acp-question" },
    payload: { requestId: "acp-question", action: "accept", values: { plan: "First step\nSecond step", enabled: false, count: 0, choices: ["A", "B"] } } });
  acpAnswer.seq = String(BigInt(view.history.committedSeq) + 1n);
  applyJobEvent(view, acpAnswer);
  assert.equal(view.tail.at(-1).answer, "plan: First step\nSecond step\nenabled: false\ncount: 0\nchoices: A\nB");
});

test("tail is bounded and terminal snapshot settles fields", () => {
  const { view, accept } = harness();
  for (let n = 0; n < 220; n++) accept("companion/notification", { message: `note ${n}` });
  assert.equal(view.tail.length, 200);
  assert.equal(view.tail[0].text, "notify_director: note 20");
  accept("companion/job-completed", { job: { status: "completed", completedAt: "2026-01-01T00:00:00.000Z" } });
  assert.equal(view.status, "completed");
  assert.equal(view.endedAt, "2026-01-01T00:00:00.000Z");
});

test("a terminal view ignores a later root turn and reports the routing diagnostic", () => {
  const job = { id: "job-1", threadId: "thread-1", turnId: "turn-1" };
  const view = createLiveView(job);
  const completed = normalizeJobEvent({ method: "companion/job-completed", params: { threadId: "thread-1",
    job: { ...job, status: "completed", completedAt: "2026-01-01T00:00:00.000Z" } } }, job);
  completed.seq = "1";
  applyJobEvent(view, completed);
  const started = normalizeJobEvent({ method: "turn/started", params: { threadId: "thread-1",
    turn: { id: "turn-2" } } }, job);
  started.seq = "2";
  const diagnostics = [];
  applyJobEvent(view, started, { onDiagnostic: (message) => diagnostics.push(message) });
  assert.equal(view.status, "completed");
  assert.equal(view.turnId, "turn-1");
  assert.equal(view.endedAt, "2026-01-01T00:00:00.000Z");
  assert.deepEqual(diagnostics, [
    "Ignored turn.started for terminal job job-1 (completed): event job=job-1, session=thread-1, turn=turn-2, terminal turn=turn-1"
  ]);
});

test("moving a completed message within a full tail does not trim another row", () => {
  const { view, accept } = harness();
  accept("item/agentMessage/delta", { itemId: "message", delta: "working" });
  for (let n = 0; n < 199; n++) accept("companion/notification", { message: `note ${n}` });
  accept("item/completed", { item: { type: "agentMessage", id: "message", text: "done" } });
  assert.equal(view.tail.length, 200);
  assert.equal(view.tail[0].text, "notify_director: note 0");
  assert.equal(view.tail.at(-1).text, "assistant: done");
  assert.equal(view.tail.filter((row) => row.type === "director.notified").length, 199);
});

test("display hides usage, user echoes and blank reasoning but retains their source and usage state", () => {
  const { view, accept } = harness();
  const usage = accept("thread/tokenUsage/updated", { tokenUsage: { total: { inputTokens: 12, outputTokens: 3, cachedInputTokens: 2 } } });
  for (const method of ["item/started", "item/completed"]) {
    const echo = accept(method, { item: { type: "userMessage", id: "echo", text: "internal" } });
    assert.equal(renderJobEvent(echo), null);
    assert.match(renderJobEvent(echo, { verbose: true }), /userMessage/);
  }
  for (const summary of [[], ["", " \n "]]) {
    const reasoning = accept("item/completed", { item: { type: "reasoning", id: "empty", summary } });
    assert.equal(renderJobEvent(reasoning), null);
    assert.deepEqual(reasoning.source.raw.params.item.summary, summary);
  }
  accept("item/reasoning/summaryTextDelta", { itemId: "blank", delta: " \n " });
  assert.deepEqual(view.tail, []);
  assert.equal(view.usage.inputTokens, 12);
  assert.equal(renderJobEvent(usage), null);
  assert.match(renderJobEvent(usage, { verbose: true }), /Tokens:/);
  const meaningful = accept("item/completed", { item: { type: "reasoning", id: "real", summary: ["Useful conclusion"] } });
  assert.equal(renderJobEvent(meaningful), "reasoning: Useful conclusion");
  assert.equal(view.tail.length, 1);
});

test("display previews are bounded by Unicode characters while raw content and lastMessage stay complete", () => {
  const { view, accept } = harness();
  const command = "nl -ba example.mjs";
  const output = `first\n${"🙂".repeat(150)}`;
  accept("item/started", { item: { type: "commandExecution", id: "cmd", command, cwd: "/repo" } });
  accept("item/commandExecution/outputDelta", { itemId: "cmd", delta: output });
  let body = view.tail.at(-1).output;
  assert.equal([...body].length, 120);
  assert.ok(body.endsWith("…"));
  const completed = accept("item/completed", { item: { type: "commandExecution", id: "cmd", command, exitCode: 0, aggregatedOutput: output } });
  body = renderJobEvent(completed).slice(`$ ${command} (exit 0) ⏎ `.length);
  assert.equal([...body].length, 120);
  assert.ok(body.endsWith("…"));
  assert.equal(completed.source.raw.params.item.aggregatedOutput, output);
  assert.ok(renderJobEvent(completed, { verbose: true }).endsWith(output.replace(/\n/g, " ⏎ ")));
  const message = `header\n${"文".repeat(350)}`;
  accept("item/agentMessage/delta", { itemId: "msg", delta: message });
  assert.equal([...view.tail.at(-1).text].length, 300);
  const assistant = accept("item/completed", { item: { type: "agentMessage", id: "msg", text: message } });
  assert.equal([...renderJobEvent(assistant)].length, 300);
  assert.ok(renderJobEvent(assistant).endsWith("…"));
  assert.equal(view.lastMessage.text, message);
  assert.equal(assistant.source.raw.params.item.text, message);
  assert.equal(renderJobEvent(assistant, { verbose: true }), `assistant: ${message.replace(/\n/g, " ⏎ ")}`);
  // Prose rows keep their breaks; every other kind is still one row, one line.
  assert.ok(view.tail.every((row) => /^(message|reasoning|question|director|control|source|plan|tool\.progress)/.test(row.type) || !row.text.includes("\n")));
  assert.ok(view.tail.some((row) => row.type.startsWith("message") && row.text.includes("\n")));
});

test("turn lifecycle stays in follow stdout but not in tail", () => {
  const { view, accept } = harness();
  const start = accept("turn/started", { turn: { id: "turn-1" } });
  const end = accept("turn/completed", { turn: { id: "turn-1", status: "completed" } });
  assert.deepEqual(view.tail, []);
  assert.equal(renderJobEvent(start), "Turn started");
  assert.equal(renderJobEvent(end), "Turn completed");
  assert.equal(renderJobEvent(start, { verbose: true }), "Turn started turn-1");
  assert.equal(renderJobEvent(end, { verbose: true }), "Turn completed turn-1");
});

test("command projection unwraps shell arguments without altering inner text or raw payload", () => {
  const cases = [
    ["/bin/zsh -lc 'npm test -- runtime.test.mjs'", "npm test -- runtime.test.mjs"],
    [String.raw`bash -lc "echo \"hello\""`, 'echo "hello"'],
    ["sh -c 'printf \"%s\\n\" \"a b\"'", 'printf "%s\\n" "a b"'],
    ["/usr/bin/bash -c '  echo one\necho two  '", "  echo one\necho two  "],
    ["zsh -lc 'echo '\"'\"'quoted'\"'\"''", "echo 'quoted'"],
    ['sh -c "printf \\"%s\\" \\$HOME"', 'printf "%s" $HOME'],
    ["sh -c 'bash -lc \"echo nested\"'", 'bash -lc "echo nested"'],
    ["npm test", "npm test"],
    ["python -c 'print(1)'", "python -c 'print(1)'"],
    ["sh -c 'echo one' extra", "sh -c 'echo one' extra"],
    ["sh -c 'unterminated", "sh -c 'unterminated"],
    ["sh -c 'echo one'; echo two", "sh -c 'echo one'; echo two"]
  ];
  for (const [command, expected] of cases) {
    const { view, accept } = harness();
    const start = accept("item/started", { item: { type: "commandExecution", id: "c", command, cwd: "/repo" } });
    assert.equal(view.activeCommands[0].command, expected, command);
    assert.equal(view.tail[0].text, `$ ${expected.replace(/\r?\n/g, " ⏎ ")}`, command);
    assert.equal(start.source.raw.params.item.command, command);
    accept("item/commandExecution/outputDelta", { itemId: "c", delta: "output" });
    assert.equal(view.tail[0].output, "output", command);
    const done = accept("item/completed", { item: { type: "commandExecution", id: "c", command, exitCode: 0, durationMs: 123, aggregatedOutput: "output" } });
    assert.equal(view.tail[0].text, `$ ${expected.replace(/\r?\n/g, " ⏎ ")}`, command);
    assert.equal(view.tail[0].output, "output", command);
    assert.equal(done.source.raw.params.item.command, command);
    assert.ok(renderJobEvent(done).includes("(exit 0)"));
  }
});

test("only completed command tail rows carry exit and duration metadata", () => {
  const { view, accept } = harness();
  accept("item/started", { item: { type: "commandExecution", id: "c", command: "sh -c 'echo ok'" } });
  accept("item/commandExecution/outputDelta", { itemId: "c", delta: "ok" });
  assert.equal(Object.hasOwn(view.tail[0], "exitCode"), false);
  assert.equal(Object.hasOwn(view.tail[0], "durationMs"), false);
  accept("item/completed", { item: { type: "commandExecution", id: "c", command: "sh -c 'echo ok'", exitCode: 0, durationMs: 42, aggregatedOutput: "ok" } });
  assert.equal(view.tail[0].exitCode, 0);
  assert.equal(view.tail[0].durationMs, 42);
  assert.equal(view.tail[0].text, "$ echo ok");
  assert.equal(view.tail[0].output, "ok");
  accept("item/completed", { item: { type: "commandExecution", id: "missing", command: "false" } });
  assert.equal(view.tail.at(-1).exitCode, null);
  assert.equal(view.tail.at(-1).durationMs, null);
  accept("item/completed", { item: { type: "agentMessage", id: "m", text: "done" } });
  assert.equal(Object.hasOwn(view.tail.at(-1), "exitCode"), false);
  assert.equal(Object.hasOwn(view.tail.at(-1), "durationMs"), false);
});

test("pending question timestamps use the broker deadline and shared default timeout", () => {
  const { view, accept } = harness();
  const event = accept("companion/question", { requestId: "q", questions: [{ question: "Choose?" }] });
  assert.equal(view.pendingQuestion.openedAt, event.occurredAt);
  assert.equal(Date.parse(view.pendingQuestion.expiresAt) - Date.parse(event.occurredAt), DEFAULT_INPUT_TIMEOUT_MS);
  accept("companion/question", { requestId: "custom", questions: [], expiresAt: 1250 });
  assert.equal(view.pendingQuestion.expiresAt, "1970-01-01T00:00:01.250Z");
  accept("companion/question", { requestId: "none", questions: [], expiresAt: null });
  assert.equal(view.pendingQuestion.expiresAt, null);
});

test("large command delta streams keep a bounded preview without rescanning accumulated output", (t) => {
  const { view, accept } = harness();
  accept("item/started", { item: { type: "commandExecution", id: "large", command: "sh -c 'cat large.txt'" } });
  const chunk = "x".repeat(8192);
  const started = performance.now();
  let last;
  for (let index = 0; index < 500; index++) last = accept("item/commandExecution/outputDelta", { itemId: "large", delta: chunk });
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 200, `500 × 8KiB deltas took ${elapsed.toFixed(1)}ms`);
  t.diagnostic(`500 × 8KiB deltas: ${elapsed.toFixed(1)}ms`);
  assert.equal(view.tail.length, 1);
  assert.equal(view.tail[0].text, "$ cat large.txt");
  assert.equal(view.tail[0].output, `${"x".repeat(119)}…`);
  const state = view._items[JSON.stringify(["thread-1", "turn-1", "large"])];
  assert.equal(state.outputPreviewTruncated, true);
  assert.ok(state.output.length <= 242);
  assert.equal(last.source.raw.params.delta, chunk);
});

test("bounded output preview handles CRLF and surrogate pairs split between deltas", () => {
  const { view, accept } = harness();
  accept("item/started", { item: { type: "commandExecution", id: "c", command: "cat file" } });
  for (const delta of ["first\r", "\n", "\ud83d", "\ude42", "x".repeat(200)]) accept("item/commandExecution/outputDelta", { itemId: "c", delta });
  // The preview keeps its breaks so the renderer can give each line a row.
  assert.equal(view.tail[0].text, "$ cat file");
  assert.equal(view.tail[0].output, `first\n🙂${"x".repeat(112)}…`);
});

test("empty terminal input is hidden only from tail, nonempty input remains visible", () => {
  const { view, accept } = harness();
  const empty = accept("item/commandExecution/terminalInteraction", { itemId: "c", processId: "5733", stdin: "" });
  assert.deepEqual(view.tail, []);
  assert.equal(renderJobEvent(empty), "stdin 5733: ");
  const input = accept("item/commandExecution/terminalInteraction", { itemId: "c", processId: "5733", stdin: "y\n" });
  assert.equal(view.tail.length, 1);
  assert.equal(view.tail[0].text, "stdin 5733: y ⏎ ");
  assert.equal(input.source.raw.params.stdin, "y\n");
});

test("live view consumes canonical payload and ignores contradictory raw source", () => {
  const job = { id: "job-canonical", executor: "acp", threadId: "session-1", request: { executorCommand: "qoder" } };
  const view = createLiveView(job);
  const event = createCanonicalEvent({
    job,
    executor: "acp",
    type: "command.started",
    identity: { sessionId: "session-1", turnId: "turn-1", toolCallId: "tool:with:colons" },
    occurredAt: "2026-09-18T00:00:00.000Z",
    receivedAt: "2026-09-18T00:00:00.000Z",
    payload: { command: "Build project", commandKnown: false, cwd: "/repo", startedAt: "2026-09-18T00:00:00.000Z" },
    source: { protocol: "acp", method: "session/update", raw: { command: "must not be used", cwd: "/wrong" } }
  });
  event.seq = "1";
  applyJobEvent(view, event);
  assert.deepEqual(view.activeCommands, [{ itemId: "tool:with:colons", command: "Build project", cwd: "/repo",
    startedAt: "2026-09-18T00:00:00.000Z", _key: JSON.stringify(["session-1", "turn-1", "tool:with:colons"]) }]);
  assert.equal(view.executor.label, "Qoder");
  assert.deepEqual(view.subAgents ?? [], []);
  assert.equal(view.tail[0].text, "$ Build project");
});

test("a canonical completion migrates and clears an active item from a legacy checkpoint", () => {
  const job = { id: "job-legacy", threadId: "thread-1" };
  const view = createLiveView(job);
  const legacyKey = "thread-1:turn-1:command-1";
  view._items[legacyKey] = { command: "npm test", turnId: "turn-1", tailSeq: "1" };
  view.activeCommands.push({ itemId: "command-1", command: "npm test", cwd: "/repo",
    startedAt: "2026-09-18T00:00:00.000Z", _key: legacyKey });
  view.tail.push({ seq: "1", at: "2026-09-18T00:00:00.000Z", type: "command.started", text: "$ npm test" });
  const event = createCanonicalEvent({ job, type: "command.completed",
    identity: { sessionId: "thread-1", turnId: "turn-1", toolCallId: "command-1" },
    payload: { command: "npm test", commandKnown: true, cwd: "/repo", status: "completed", exitCode: 0,
      signal: null, durationMs: 10, output: [], outputText: null },
    source: { protocol: "local", method: "test/completed", raw: null } });
  event.seq = "2";
  applyJobEvent(view, event);
  assert.deepEqual(view.activeCommands, []);
  assert.equal(view._items[legacyKey], undefined);
  assert.equal(Object.keys(view._items).length, 0);
  assert.equal(view.tail[0].exitCode, 0);
});

test("the view names the model and the effort a task runs on, and stays quiet without them", () => {
  // A Codex turn is started with the pair the request names, so that is the pair.
  const codex = createLiveView({ id: "job-codex", executor: "codex", request: { model: "gpt-6-astra", effort: "high" } });
  assert.equal(codex.model, "gpt-6-astra");
  assert.equal(codex.effort, "high");

  // An ACP session is told a model and asks for an effort, and which rung took
  // effect comes back on the record as executorEffort: it wins over the ask,
  // which stands in only until the session has answered for it.
  const asked = createLiveView({ id: "job-acp", executor: "acp",
    request: { executorModel: "dfmodel", executorEffort: "xhigh" } });
  assert.deepEqual({ model: asked.model, effort: asked.effort }, { model: "dfmodel", effort: "xhigh" });
  const settled = createLiveView({ id: "job-acp", executor: "acp", executorModel: "codex/gpt-6.3-astra", executorEffort: "max",
    request: { executorModel: "dfmodel", executorEffort: "xhigh" } });
  assert.deepEqual({ model: settled.model, effort: settled.effort }, { model: "codex/gpt-6.3-astra", effort: "max" });
  const reportedDefault = createLiveView({ id: "job-acp", executor: "acp", executorModel: "gemini-4-neon",
    request: { executorModel: null, executorEffort: null } });
  assert.deepEqual({ model: reportedDefault.model, effort: reportedDefault.effort }, { model: "gemini-4-neon", effort: null });
  const unexposed = createLiveView({ id: "job-acp", executor: "acp", executorSessionId: "session-1",
    request: { executorEffort: "xhigh" } });
  assert.equal(unexposed.effort, null);

  // A record that names neither says nothing rather than "unknown", and an
  // event cannot invent one: the pane draws what the record knows and leaves
  // the rest off the row.
  assert.deepEqual(jobConfig({ id: "job-plain" }), { model: null, effort: null });
  const bare = createLiveView({ id: "job-plain" });
  assert.equal(bare.model, null);
  assert.equal(bare.effort, null);
  const event = createCanonicalEvent({ job: { id: "job-plain" }, type: "turn.started",
    identity: { sessionId: "thread-1", turnId: "turn-1" }, payload: { ordinal: 0, prompt: [] } });
  event.seq = "1";
  applyJobEvent(bare, event);
  assert.equal(bare.model, null);
  assert.equal(bare.effort, null);
});

test("a question's event line carries its request id and the ids its answer is keyed by", () => {
  assert.equal(questionIds([{ id: "scope" }, { id: "depth" }]), " ids=scope,depth");
  assert.equal(questionIds([]), "");
  assert.equal(questionIds(undefined), "");
  const event = { type: "question.opened", occurredAt: "2026-10-17T00:00:00.000Z", identity: {},
    payload: { requestId: "2", message: "Which scope?", mode: "form", fields: [{ id: "scope" }], url: null, openedAt: "2026-10-17T00:00:00.000Z", expiresAt: null } };
  assert.match(renderJobEvent(event), /Question request=2 ids=scope: Which scope\?/);
});

test("terminal failure and cancellation events carry their reason in logs and live tail", () => {
  for (const { type, payload, line, tail } of [
    { type: "job.failed", payload: { status: "failed", error: { message: "ACP connection closed (signal SIGTERM)\nfatal stderr" }, reason: { message: "fallback" } },
      line: "Job failed: ACP connection closed (signal SIGTERM) ⏎ fatal stderr",
      tail: "Job failed: ACP connection closed (signal SIGTERM)\nfatal stderr" },
    { type: "job.cancelled", payload: { status: "cancelled", error: null, reason: { message: "Cancelled by user." } },
      line: "Job cancelled: Cancelled by user.",
      tail: "Job cancelled: Cancelled by user." },
    { type: "job.failed", payload: { status: "failed", error: null, reason: null },
      line: "Job failed", tail: "Job failed" },
    { type: "job.completed", payload: { status: "completed", error: null, reason: { message: "end_turn" } },
      line: "Job completed", tail: "Job completed" }
  ]) {
    const view = createLiveView({ id: "job-1" });
    const event = createCanonicalEvent({ job: { id: "job-1" }, type,
      identity: { sessionId: "thread-1", turnId: "turn-1" },
      payload: { completedAt: "2026-10-17T00:00:00.000Z", finalMessages: [], ...payload } });
    event.seq = "1";
    assert.equal(renderJobEvent(event), line, type);
    applyJobEvent(view, event);
    assert.equal(view.tail[0].text, tail, type);
  }
});

test("command lifecycle updates placeholder commands in place and prefers known completed commands", () => {
  const cases = [
    {
      name: "placeholder start overwritten by known completion (history replay)",
      events: [
        { type: "command.started", at: "2026-11-24T10:00:00.000Z", payload: { command: "Terminal", commandKnown: false, cwd: null, startedAt: "2026-11-24T10:00:00.000Z" } },
        { type: "command.completed", at: "2026-11-24T10:00:02.000Z", payload: { command: "pwd", commandKnown: true, cwd: "/repo", status: "completed", exitCode: null, signal: null, durationMs: null, output: [], outputText: null } },
      ],
      finalActive: [],
      finalText: "$ pwd",
    },
    {
      name: "same-key command.started updates activeCommands and tail in place keeping initial startedAt",
      events: [
        { type: "command.started", at: "2026-11-24T10:00:00.000Z", payload: { command: "Terminal", commandKnown: false, cwd: null, startedAt: "2026-11-24T10:00:00.000Z" } },
        { type: "command.started", at: "2026-11-24T10:00:01.000Z", payload: { command: "ls -la", commandKnown: true, cwd: "/repo", startedAt: "2026-11-24T10:00:01.000Z" } },
      ],
      finalActive: [{ itemId: "cmd-1", command: "ls -la", cwd: "/repo", startedAt: "2026-11-24T10:00:00.000Z", _key: JSON.stringify(["session-1", "turn-1", "cmd-1"]) }],
      finalText: "$ ls -la",
    },
    {
      name: "known start preserved when completion carries unknown placeholder or empty command",
      events: [
        { type: "command.started", at: "2026-11-24T10:00:00.000Z", payload: { command: "npm test", commandKnown: true, cwd: "/repo", startedAt: "2026-11-24T10:00:00.000Z" } },
        { type: "command.completed", at: "2026-11-24T10:00:02.000Z", payload: { command: "Terminal", commandKnown: false, cwd: null, status: "completed", exitCode: 0, signal: null, durationMs: 5, output: [], outputText: null } },
      ],
      finalActive: [],
      finalText: "$ npm test",
    },
    {
      name: "known start preserved when completion has empty command string",
      events: [
        { type: "command.started", at: "2026-11-24T10:00:00.000Z", payload: { command: "npm test", commandKnown: true, cwd: "/repo", startedAt: "2026-11-24T10:00:00.000Z" } },
        { type: "command.completed", at: "2026-11-24T10:00:02.000Z", payload: { command: "", commandKnown: true, cwd: null, status: "completed", exitCode: 0, signal: null, durationMs: 5, output: [], outputText: null } },
      ],
      finalActive: [],
      finalText: "$ npm test",
    },
  ];
  for (const c of cases) {
    const job = { id: "job-cmd", executor: "acp", threadId: "session-1" };
    const view = createLiveView(job);
    c.events.forEach((step, index) => {
      const event = createCanonicalEvent({
        job, executor: "acp", type: step.type,
        identity: { sessionId: "session-1", turnId: "turn-1", toolCallId: "cmd-1" },
        occurredAt: step.at, receivedAt: step.at, payload: step.payload,
      });
      event.seq = String(index + 1);
      applyJobEvent(view, event);
    });
    assert.deepEqual(view.activeCommands, c.finalActive, c.name);
    assert.equal(view.tail.length, 1, c.name);
    assert.equal(view.tail[0].text, c.finalText, c.name);
  }
});

test("executorView maps ACP launcher commands including cc-acp and claude-agent-acp", () => {
  const cases = [
    [{ executor: "acp", request: { executorCommand: "/Users/test/.local/bin/cc-acp" } }, { kind: "acp", label: "CCA" }],
    [{ executor: "acp", request: { executorCommand: "cc-acp.mjs" } }, { kind: "acp", label: "CCA" }],
    [{ executor: "acp", request: { executorCommand: "/usr/local/bin/claude-agent-acp" } }, { kind: "acp", label: "CCA" }],
    [{ executor: "acp", request: { executorCommand: "claude-agent-acp.cmd" } }, { kind: "acp", label: "CCA" }],
    [{ executor: "acp", request: { executorCommand: "dsh-acp" } }, { kind: "acp", label: "DSH" }],
    [{ executor: "acp", request: { executorCommand: "qodercli" } }, { kind: "acp", label: "Qoder" }],
    [{ executor: "acp", request: { executorCommand: "agy_acp_server.par" } }, { kind: "acp", label: "Antigravity" }],
    [{ executor: "acp", request: { executorCommand: "/Users/test/.local/bin/freehand" } }, { kind: "acp", label: "Freehand" }],
    [{ executor: "acp", request: { executorCommand: "/repo/skills/code-director/scripts/freehand-acp.sh" } }, { kind: "acp", label: "Freehand" }],
    [{ executor: "acp", request: { executorCommand: "freehand" } }, { kind: "acp", label: "Freehand" }],
    [{ executor: "acp", request: { executorCommand: "/usr/local/bin/pi-acp" } }, { kind: "acp", label: "Pi" }],
    [{ executor: "acp", request: { executorCommand: "pi-acp" } }, { kind: "acp", label: "Pi" }],
    [{ executor: "acp", request: { executorCommand: "other-agent" } }, { kind: "acp", label: "ACP" }],
    [{ executor: "codex" }, { kind: "codex", label: "Codex" }],
  ];
  for (const [job, expected] of cases) {
    assert.deepEqual(executorView(job), expected, JSON.stringify(job));
  }
  assert.equal(executorView({ executor: "acp", request: { executorCommand: "cc-acp" } }).label.toLowerCase(), "cca");
});

test("reasoning deltas after a tool call restore thinkingSince without a fresh reasoning.started", () => {
  const job = { id: "job-think", executor: "acp", threadId: "session-1" };
  const view = createLiveView(job);
  const push = (seq, type, at, payload) => {
    const event = createCanonicalEvent({
      job, executor: "acp", type,
      identity: { sessionId: "session-1", turnId: "turn-1", messageId: "reasoning:turn-1/reasoning/0" },
      occurredAt: at, receivedAt: at, payload,
    });
    event.seq = String(seq);
    applyJobEvent(view, event);
  };
  push(1, "reasoning.started", "2026-11-24T14:53:15.000Z", { summaryIndex: null });
  assert.equal(view.thinkingSince, "2026-11-24T14:53:15.000Z");
  push(2, "tool.completed", "2026-11-24T14:55:29.000Z", { tool: { name: "read_file", title: "File a.py", status: "completed" } });
  assert.equal(view.thinkingSince, null);
  push(3, "reasoning.text.delta", "2026-11-24T14:55:39.000Z", { delta: "analyzing...", summaryIndex: null });
  push(4, "reasoning.text.delta", "2026-11-24T14:56:10.000Z", { delta: "more...", summaryIndex: null });
  assert.equal(view.thinkingSince, "2026-11-24T14:55:39.000Z");
  push(5, "message.delta", "2026-11-24T15:00:05.000Z", { role: "assistant", block: { type: "text", text: "Done." } });
  assert.equal(view.thinkingSince, null);
});

test("mcpServer/startupStatus/updated shows starting servers, clears on ready, and keeps failures visible", async () => {
  const recorded = [];
  const adapter = new CodexEventAdapter((event) => recorded.push(event));
  // Notification arriving during thread/start is buffered and replayed on bindSession.
  await adapter.accept({
    method: "mcpServer/startupStatus/updated",
    params: { threadId: "thread-1", name: "github", environmentId: null, status: "starting", error: null, failureReason: null },
    emittedAtMs: 1000
  });
  assert.equal(recorded.length, 0);
  await adapter.bindSession("thread-1", { id: "job-1", threadId: "thread-1" });
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].type, "mcp.startup.updated");
  assert.equal(renderJobEvent(recorded[0]), "MCP github: starting");

  const { view, accept } = harness();
  const s1 = accept("mcpServer/startupStatus/updated", { name: "github", environmentId: null, status: "starting", error: null, failureReason: null });
  const s2 = accept("mcpServer/startupStatus/updated", { name: "broken", environmentId: null, status: "starting", error: null, failureReason: null });
  assert.deepEqual(view.tail.map((row) => row.text), ["MCP github: starting", "MCP broken: starting"]);
  assert.equal(renderJobEvent(s1), "MCP github: starting");
  assert.equal(renderJobEvent(s2), "MCP broken: starting");

  const ready = accept("mcpServer/startupStatus/updated", { name: "github", environmentId: null, status: "ready", error: null, failureReason: null });
  assert.equal(renderJobEvent(ready), "MCP github: ready");
  assert.deepEqual(view.tail.map((row) => row.text), ["MCP broken: starting"]);

  const failed = accept("mcpServer/startupStatus/updated", {
    name: "broken", environmentId: null, status: "failed", error: "connection refused", failureReason: "reauthenticationRequired"
  });
  assert.equal(renderJobEvent(failed), "MCP broken: failed — connection refused");
  assert.deepEqual(view.tail.map((row) => row.text), ["MCP broken: failed — connection refused"]);
});

test("hook/started and hook/completed are not rendered into the event stream or task pane", () => {
  const { view, accept } = harness();
  for (const [method, status] of [["hook/started", "running"], ["hook/completed", "completed"]]) {
    const event = accept(method, {
      turnId: "turn-1",
      run: { id: "run-1", eventName: "preToolUse", handlerType: "command", status, durationMs: status === "completed" ? 12 : null, entries: [] }
    });
    assert.equal(renderJobEvent(event), null);
  }
  assert.deepEqual(view.tail, []);
});

test("model/rerouted updates view.model for root job and records trace event", () => {
  const { view, accept } = harness({ request: { model: "gpt-5.4", effort: "high" } });
  assert.equal(view.model, "gpt-5.4");
  const rerouted = accept("model/rerouted", { fromModel: "gpt-5.4", toModel: "gpt-5.3", reason: "highRiskCyberActivity" });
  assert.equal(rerouted.type, "model.rerouted");
  assert.equal(renderJobEvent(rerouted), "Model rerouted: gpt-5.4 → gpt-5.3 (highRiskCyberActivity)");
  assert.equal(view.model, "gpt-5.3");
  assert.deepEqual(view.tail.map((row) => row.text), ["Model rerouted: gpt-5.4 → gpt-5.3 (highRiskCyberActivity)"]);

  // A sub-agent reroute does not overwrite the root job's model.
  const childEvent = normalizeJobEvent(
    { method: "model/rerouted", params: { threadId: "child-1", turnId: "turn-c", fromModel: "gpt-5.4", toModel: "gpt-5.2", reason: "highRiskCyberActivity" } },
    { id: "job-1" },
    { id: "child-1", path: "reviewer", parentId: "thread-1" }
  );
  childEvent.seq = "99";
  applyJobEvent(view, childEvent);
  assert.equal(view.model, "gpt-5.3");
});
