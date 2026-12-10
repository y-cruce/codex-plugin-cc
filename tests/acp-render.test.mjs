import test from "node:test";
import assert from "node:assert/strict";

import { AcpEventAdapter } from "../plugins/codex/scripts/lib/executors/acp-event-adapter.mjs";
import { AcpExecutorJobPort } from "../plugins/codex/scripts/lib/executors/acp-driver.mjs";
import { normalizeCodexEvent } from "../plugins/codex/scripts/lib/executors/codex-event-adapter.mjs";
import { applyJobEvent, createLiveView, renderJobEvent } from "../plugins/codex/scripts/lib/job-event-model.mjs";
import { liveTree } from "../plugins/codex/hooks/live-tool-row/view.ts";
import { textOf } from "./fixtures/live-tool-row.mjs";

const element = (type) => ({ children, ...props }) => ({ type, props, children: [children ?? props.label ?? ""].flat() });
const ui = Object.fromEntries(["Box", "Text", "Markdown", "Button"].map((type) => [type, element(type)]));

function harness(options = {}) {
  const job = { id: "acp-render", executor: "acp", startedAt: "2026-10-23T00:00:00Z" };
  const view = createLiveView(job);
  const events = [];
  const record = (event) => {
    event.seq = String(events.length + 1);
    events.push(event);
    applyJobEvent(view, event);
  };
  const adapter = new AcpEventAdapter(record, { job, receiveTime: options.receiveTime, streamedToolInput: options.streamedToolInput });
  adapter.bindSession("session");
  const update = (sessionUpdate, content) => adapter.accept({ sessionId: "session", update: { sessionUpdate, ...content } });
  const draw = (open = false, now = Date.now()) => textOf(liveTree(ui, { ...view, activeCommands: [] }, 160, now, 48,
    undefined, 200, false, { Button: ui.Button, isOpen: () => open, toggle() {} }));
  return { job, view, events, adapter, record, update, draw };
}

test("ACP submitted steering, accepted queue and interrupt messages use director rows, including during a sub-agent", async () => {
  for (const mode of ["queued", "interrupt", "steer"]) {
    const h = harness();
    await h.adapter.startTurn("turn", []);
    h.adapter.subagent = { id: "child", path: "Explore" };
    const port = new AcpExecutorJobPort({ job: h.job, createQueuedRound: () => ({ job: { id: "next" } }) });
    port.adapter = h.adapter;
    port.sessionId = "session";
    port.activeTurn = { turnId: "turn", done: Promise.resolve({ status: "interrupted" }) };
    port.connection = { cancel: async () => {} };
    const prompt = [{ type: "text", text: "Keep the focused tests.\nReport evidence." }];
    if (mode === "queued") await port.queuePrompt({ turnId: "turn", prompt });
    else if (mode === "interrupt") await port.interruptTurn({ sessionId: "session", turnId: "turn", replacementPrompt: prompt, timeoutMs: 100 });
    else await h.adapter.controlMessage(prompt, "steer", "turn");
    const [control] = h.events.filter((event) => event.type === "control.message.updated");
    assert.ok(control, mode);
    const codex = normalizeCodexEvent({ method: "companion/control-message", params: {
      message: prompt[0].text, interrupt: mode === "interrupt", status: "accepted",
      ...(mode === "queued" ? { queued: true, queuedJobId: "next" } : {}),
    } }, h.job);
    assert.deepEqual(control.payload, mode === "steer" ? { ...codex.payload, mode: "steer", accepted: null, sent: true, consumed: null } : codex.payload);
    assert.equal(control.identity.turnId, "turn");
    assert.equal(control.agent, undefined, "director messages belong to the parent");
    assert.match(h.draw(), mode === "interrupt" ? /◆ ↓ Director interrupt/ : mode === "steer" ? /◆ ↓ Director steer/ : /◆ ↓ Director message/);
    assert.ok(h.draw().includes(mode === "queued" ? prompt[0].text.replace(/\s+/gu, " ") : prompt[0].text));
    if (mode === "queued") assert.equal(h.view.queuedPrompts[0].text, prompt[0].text);

    const count = h.events.length;
    if (mode === "queued") await assert.rejects(port.queuePrompt({ turnId: "stale", prompt }));
    else if (mode === "interrupt") {
      port.connection.cancel = async () => { throw new Error("cancel failed"); };
      await assert.rejects(port.interruptTurn({ sessionId: "session", turnId: "turn", replacementPrompt: prompt }), /cancel failed/);
    } else await assert.rejects(port.steerPrompt({ sessionId: "session", turnId: "turn", prompt }));
    assert.equal(h.events.length, count, "rejected controls draw no accepted message");
  }
});

test("ACP streamed execute, read and edit tool calls update in place without duplicating paths or losing file changes", async () => {
  // Streamed execute: placeholder title refined mid-run, refined only at completion, or already known on first frame.
  const commandCases = [
    {
      name: "cca refines command while running",
      updates: [
        ["tool_call", { toolCallId: "cmd-1", kind: "execute", title: "Terminal", rawInput: {}, status: "pending" }],
        ["tool_call_update", { toolCallId: "cmd-1", title: "ls -la", rawInput: { command: "ls -la", cwd: "/repo" }, status: "in_progress" }],
        ["tool_call_update", { toolCallId: "cmd-1", title: "ls -la", status: "in_progress" }],
      ],
      runningCmd: "ls -la",
      runningCwd: "/repo",
      startedCount: 1,
      finish: { toolCallId: "cmd-1", status: "completed" },
      finalText: "$ ls -la",
    },
    {
      name: "cca sends command only at completion",
      updates: [
        ["tool_call", { toolCallId: "cmd-2", kind: "execute", title: "Terminal", rawInput: {}, status: "pending" }],
      ],
      runningCmd: null,
      runningCwd: null,
      startedCount: 0,
      finish: { toolCallId: "cmd-2", title: "git status", rawInput: { command: "git status" }, status: "completed" },
      finalText: "$ git status",
    },
    {
      name: "cca call stopped before its command arrives leaves no row",
      updates: [
        ["tool_call", { toolCallId: "cmd-4", kind: "execute", title: "Terminal", rawInput: {}, status: "pending" }],
      ],
      runningCmd: null,
      runningCwd: null,
      startedCount: 0,
      finish: { toolCallId: "cmd-4", status: "failed" },
      finalText: null,
    },
    {
      name: "initial command avoids duplicate started event",
      updates: [
        ["tool_call", { toolCallId: "cmd-3", kind: "execute", title: "pwd", rawInput: { command: "pwd", cwd: "/repo" }, status: "pending" }],
        ["tool_call_update", { toolCallId: "cmd-3", rawInput: { command: "pwd", cwd: "/repo" }, status: "in_progress" }],
      ],
      runningCmd: "pwd",
      runningCwd: "/repo",
      startedCount: 1,
      finish: { toolCallId: "cmd-3", status: "completed" },
      finalText: "$ pwd",
    },
    {
      name: "pi-acp refines bash command via title without rawInput",
      updates: [
        ["tool_call", { toolCallId: "cmd-pi", kind: "execute", title: "bash", status: "pending", _meta: { terminal_info: { terminal_id: "cmd-pi", cwd: "/repo" } } }],
        ["tool_call_update", { toolCallId: "cmd-pi", kind: "execute", title: "git status --short", status: "in_progress" }],
        ["tool_call_update", { toolCallId: "cmd-pi", status: "in_progress", _meta: { terminal_output: { terminal_id: "cmd-pi", data: "M a.js\n" } } }],
      ],
      runningCmd: "git status --short",
      runningCwd: "/repo",
      startedCount: 1,
      finish: { toolCallId: "cmd-pi", status: "completed", _meta: { terminal_exit: { terminal_id: "cmd-pi", exit_code: 0 } } },
      finalText: "$ git status --short",
    },
  ];
  for (const c of commandCases) {
    let tick = Date.parse("2026-10-23T00:00:00Z");
    const h = harness({ receiveTime: () => new Date((tick += 1000)), streamedToolInput: true });
    await h.adapter.startTurn("turn", []);
    for (const [kind, body] of c.updates) await h.update(kind, body);
    assert.equal(h.events.filter((e) => e.type === "command.started").length, c.startedCount, c.name);
    if (c.runningCmd === null) {
      // No placeholder row before the command is known.
      assert.equal(h.view.activeCommands.length, 0, c.name);
      assert.equal(h.view.tail.length, 0, c.name);
    } else {
      const firstStartedAt = h.events.find((e) => e.type === "command.started").occurredAt;
      assert.equal(h.view.activeCommands.length, 1, c.name);
      assert.equal(h.view.activeCommands[0].command, c.runningCmd, c.name);
      assert.equal(h.view.activeCommands[0].cwd, c.runningCwd, c.name);
      assert.equal(h.view.activeCommands[0].startedAt, firstStartedAt, c.name);
      assert.equal(h.view.tail.length, 1, c.name);
      assert.equal(h.view.tail[0].text, `$ ${c.runningCmd}`, c.name);
    }
    await h.update("tool_call_update", c.finish);
    assert.equal(h.view.activeCommands.length, 0, c.name);
    assert.equal(h.view.tail.length, c.finalText === null ? 0 : 1, c.name);
    if (c.finalText !== null) assert.equal(h.view.tail[0].text, c.finalText, c.name);
  }

  // Read title deduplication across cca (absolute/relative) and agy (view_file).
  const readCases = [
    ["cca absolute path", "Read /Users/test/SKILL.md", { file_path: "/Users/test/SKILL.md" }, "Read /Users/test/SKILL.md"],
    ["cca relative path", "Read skills/sls/SKILL.md", { file_path: "/Users/test/repo/skills/sls/SKILL.md" }, "Read skills/sls/SKILL.md"],
    ["cca path with explicit line range", "Read /repo/a.ts", { file_path: "/repo/a.ts", start_line: 10, end_line: 20 }, "Read /repo/a.ts (lines 10–20)"],
    ["agy view_file keeps path and range", "Running view_file", { file_path: "/repo/src/App.jsx", start_line: 0, end_line: 99 }, "Running view_file: /repo/src/App.jsx (lines 0–99)"],
  ];
  for (const [name, title, rawInput, expected] of readCases) {
    const h = harness();
    await h.adapter.startTurn("turn", []);
    await h.update("tool_call", { toolCallId: "read", kind: "read", title, rawInput, status: "pending" });
    await h.update("tool_call_update", { toolCallId: "read", status: "completed" });
    assert.equal(h.events.at(-1).payload.tool.title, expected, name);
  }

  // Streamed Write/Edit starts empty then transitions to fileChange.*; Qoder empty diff at creation remains tool.*.
  const editCases = [
    {
      name: "cca streamed Write",
      updates: [
        ["tool_call", { toolCallId: "w1", kind: "edit", title: "Preparing file…", rawInput: {}, content: [], locations: [], status: "pending", _meta: { claudeCode: { toolName: "Write" } } }],
        ["tool_call_update", { toolCallId: "w1", title: "Write /repo/note.md", rawInput: { file_path: "/repo/note.md" }, content: [{ type: "diff", path: "/repo/note.md", oldText: null }], locations: [{ path: "/repo/note.md" }], status: "pending" }],
        ["tool_call_update", { toolCallId: "w1", rawInput: { file_path: "/repo/note.md", content: "# hi\n" }, content: [{ type: "diff", path: "/repo/note.md", oldText: null, newText: "# hi\n" }], status: "pending" }],
        ["tool_call_update", { toolCallId: "w1", status: "completed" }],
      ],
      expectedTypes: ["tool.started", "tool.updated", "fileChange.started", "fileChange.completed"],
      expectedFiles: [{ path: "/repo/note.md", kind: "add", additions: null, deletions: null }],
    },
    {
      name: "cca streamed Edit",
      updates: [
        ["tool_call", { toolCallId: "e1", kind: "edit", title: "Edit", rawInput: {}, content: [], locations: [], status: "pending", _meta: { claudeCode: { toolName: "Edit" } } }],
        ["tool_call_update", { toolCallId: "e1", title: "Edit /repo/note.md", rawInput: { file_path: "/repo/note.md" }, locations: [{ path: "/repo/note.md" }], status: "pending" }],
        ["tool_call_update", { toolCallId: "e1", rawInput: { file_path: "/repo/note.md", old_string: "hi", new_string: "bye" }, content: [{ type: "diff", path: "/repo/note.md", oldText: "hi", newText: "bye" }], status: "pending" }],
        ["tool_call_update", { toolCallId: "e1", status: "completed" }],
      ],
      expectedTypes: ["tool.started", "fileChange.started", "fileChange.patch.updated", "fileChange.completed"],
      expectedFiles: [{ path: "/repo/note.md", kind: "update", additions: null, deletions: null }],
    },
    {
      name: "qoder empty diff at creation stays non-file tool",
      updates: [
        ["tool_call", { toolCallId: "q1", kind: "edit", title: "Edit file", content: [{ type: "diff", path: "file", oldText: "", newText: "" }], locations: [{ path: "file" }], rawInput: { subject: "task" }, _meta: { qoder: { toolName: "TaskCreate" } }, status: "pending" }],
        ["tool_call_update", { toolCallId: "q1", status: "completed", content: [{ type: "content", content: { type: "text", text: "ok" } }] }],
      ],
      expectedTypes: ["tool.started", "tool.completed"],
      expectedFiles: [],
    },
  ];
  for (const c of editCases) {
    const h = harness();
    await h.adapter.startTurn("turn", []);
    for (const [kind, body] of c.updates) await h.update(kind, body);
    const emitted = h.events.filter((e) => e.type !== "turn.started").map((e) => e.type);
    assert.deepEqual(emitted, c.expectedTypes, c.name);
    assert.deepEqual(h.view.files, c.expectedFiles, c.name);
    assert.equal(h.view.tail.length, c.expectedFiles.length ? 1 : 0, c.name);
  }
});

test("ACP shell lifecycle renders one command or tool row, including legacy progress and failures without exit codes", async () => {
  for (const [kind, status] of [["execute", "completed"], ["other", "completed"], ["execute", "failed"]]) {
    const h = harness();
    await h.adapter.startTurn("turn", []);
    await h.update("tool_call", { toolCallId: "shell", kind, title: kind === "execute" ? "echo hello" : "bash",
      rawInput: { command: "echo hello" }, status: "pending" });
    await h.update("tool_call_update", { toolCallId: "shell", status: "in_progress" });
    // Old segments contain this title-only event for every execute update.
    if (kind === "execute") h.record(h.adapter.event("tool.progress", { message: "echo hello", content: [] }, { toolCallId: "shell" }));
    await h.update("tool_call_update", { toolCallId: "shell", status,
      content: [{ type: "content", content: { type: "text", text: status === "failed" ? "denied" : "hello" } }] });
    h.view.status = "completed";
    assert.equal(h.view.tail.length, 1, `${kind}/${status}`);
    assert.equal((h.draw(true).match(/echo hello/g) ?? []).length, 1);
    if (status === "failed") {
      assert.match(h.draw(), /failed/);
      assert.doesNotMatch(h.draw(), /Ran 1 shell command/);
    } else if (kind === "execute") assert.match(h.draw(), /Ran 1 shell command/);
  }
});

test("a tool titled with its own name shows the argument it was given and is counted by that name", async () => {
  const h = harness();
  await h.adapter.startTurn("turn", []);
  // DSH sends the tool's name as the title and what it was given in rawInput:
  // every row read "read" or "grep" alone, and the fold counted them all as
  // generic tools.
  for (const [toolCallId, title, rawInput] of [["call-1", "read", { file_path: "/repo/src/adapter.mjs" }],
    ["call-2", "grep", { pattern: "EXECUTION_WINDOW", path: "/repo" }], ["call-3", "bash", { command: "npm test" }]]) {
    await h.update("tool_call", { toolCallId, title, kind: "other", rawInput, status: "pending" });
    await h.update("tool_call_update", { toolCallId, status: "completed" });
  }
  h.view.status = "completed";
  const drawn = h.draw(true);
  assert.match(drawn, /● read: \/repo\/src\/adapter\.mjs/);
  assert.match(drawn, /● grep: EXECUTION_WINDOW/);
  assert.match(drawn, /● bash: npm test/);
  // Folded clauses keep the pane's own order (searches, reads, then tools).
  assert.match(drawn, /Searched for 1 pattern, read 1 file, called 1 tool/);
});

test("a title that says more than the tool's name keeps the agent's own wording", async () => {
  const h = harness();
  await h.adapter.startTurn("turn", []);
  await h.update("tool_call", { toolCallId: "call-1", title: "Inspect fixture", kind: "other", status: "pending",
    rawInput: { path: "README.md" } });
  assert.equal(h.events.at(-1).payload.tool.title, "Inspect fixture");
  // The detail is one line however the argument spelled its breaks, and a
  // value the title already carries is not repeated.
  await h.update("tool_call_update", { toolCallId: "call-2", title: "Shell", kind: "other",
    rawInput: { description: "a\nb  c" } });
  assert.equal(h.events.at(-1).payload.tool.title, "Shell: a b c");
  await h.update("tool_call_update", { toolCallId: "call-2", title: "a b c", rawInput: { description: "a b c" } });
  assert.equal(h.events.at(-1).payload.tool.title, "a b c");
});

test("DSH's task list call becomes the pane's plan instead of a row naming the tool", async () => {
  const h = harness();
  await h.adapter.startTurn("turn", []);
  await h.update("tool_call", { toolCallId: "call-1", title: "todo_write", kind: "other", status: "pending",
    rawInput: { todos: [{ content: "Read the rules", status: "completed" }, { content: "Check the pane", status: "in_progress" }] } });
  await h.update("tool_call_update", { toolCallId: "call-1", status: "completed" });
  assert.deepEqual(h.view.plan.entries.map((entry) => [entry.content, entry.status]),
    [["Read the rules", "completed"], ["Check the pane", "in_progress"]]);
  assert.equal(h.view.tail.length, 0, "the list is drawn at the foot, not as a trace row");
  const drawn = h.draw();
  assert.match(drawn, /Plan · 1\/2/);
  assert.match(drawn, /☑ Read the rules/);
  assert.match(drawn, /▸ Check the pane/);
});

test("Antigravity file reads show the file and requested lines throughout the tool lifecycle", async () => {
  for (const status of ["completed", "failed"]) {
    const h = harness();
    await h.adapter.startTurn("turn", []);
    await h.update("tool_call", { toolCallId: "read", kind: "read", title: "Running view_file", status: "in_progress" });
    assert.match(h.draw(), /Running view_file/);
    await h.update("tool_call_update", { toolCallId: "read",
      rawInput: { file_path: "/repo/src/ExecutionView.jsx", start_line: 0, end_line: 799 } });
    const title = "Running view_file: /repo/src/ExecutionView.jsx (lines 0–799)";
    assert.equal(h.events.at(-1).payload.tool.title, title);
    assert.ok(h.draw().includes(title));
    await h.update("tool_call_update", { toolCallId: "read", status,
      rawOutput: status === "failed" ? "Cannot view file: missing" : "Read ExecutionView.jsx" });
    h.view.status = "completed";
    assert.equal(h.view.tail.length, 1);
    assert.ok(h.draw(true).includes(title));
    assert.equal(h.events.at(-1).payload.tool.error?.message ?? null, status === "failed" ? "Cannot view file: missing" : null);
  }
});

test("Qoder replies stay in the 200-row view when tool lifecycle updates follow them", async () => {
  const h = harness();
  await h.adapter.startTurn("turn", []);
  await h.update("agent_message_chunk", { content: { type: "text", text: "Checking the adapter." } });
  for (let index = 0; index < 75; index++) {
    for (const kind of ["execute", "read"]) {
      const toolCallId = `${kind}-${index}`;
      await h.update("tool_call", { toolCallId, kind, title: kind === "read" ? "Read adapter.mjs" : "pwd", status: "pending" });
      await h.update("tool_call_update", { toolCallId, status: "in_progress" });
      await h.update("tool_call_update", { toolCallId, status: "completed" });
    }
    if (index === 0) await h.update("agent_message_chunk", { content: { type: "text", text: "Found the cause." } });
  }
  await h.adapter.completeTurn({ stopReason: "end_turn" });
  assert.equal(h.view.tail.length, 152);
  assert.deepEqual(h.view.tail.filter((event) => event.type.startsWith("message.")).map((event) => event.body),
    ["Checking the adapter.", "Found the cause."]);
  assert.match(h.draw(), /Checking the adapter\./);
  assert.match(h.draw(), /Found the cause\./);
});

test("ACP user echoes stay out of assistant text and match Codex's hidden userMessage items", async () => {
  const h = harness();
  await h.adapter.startTurn("turn", []);
  for (const [sessionUpdate, text] of [["agent_message_chunk", "Answer"], ["user_message_chunk", "Internal prompt echo"]]) {
    await h.update(sessionUpdate, { messageId: "same-id", content: { type: "text", text } });
  }
  assert.equal(h.view.lastMessage.text, "Answer");
  await h.adapter.completeTurn({ stopReason: "end_turn" });
  const echo = h.events.find((event) => event.type === "message.completed" && event.payload.message.role === "user");
  assert.equal(renderJobEvent(echo), null);
  assert.match(renderJobEvent(echo, { verbose: true }), /^user:/);
  assert.doesNotMatch(h.draw(), /Internal prompt echo/);
});

test("ACP item, Markdown and file plans render and plan_removed clears them", async () => {
  for (const [plan, expected] of [
    [{ type: "items", entries: [{ content: "Check adapter", status: "pending" }] }, "Check adapter"],
    [{ type: "markdown", content: "Check adapter\nThen run tests" }, "Check adapter\nThen run tests"],
    [{ type: "file", uri: "file:///repo/plan.md" }, "file:///repo/plan.md"],
  ]) {
    const h = harness();
    await h.update("plan_update", { plan: { planId: "plan", ...plan } });
    assert.ok(h.draw().includes(expected), plan.type);
    await h.update("plan_removed", { planId: "plan" });
    assert.ok(!h.draw().includes(expected), plan.type);
  }
});

test("Antigravity manage_task calls show action-specific background task titles and fall back when incomplete", async () => {
  const h = harness();
  await h.adapter.startTurn("turn", []);
  const cases = [
    [{ Action: "status", TaskId: "eacf1062-c868-4ece-99d3-6ba021370a37/task-1087" }, "Check background task-1087"],
    [{ Action: "kill", TaskId: "eacf1062-c868-4ece-99d3-6ba021370a37/task-1087" }, "Stop background task-1087"],
    [{ Action: "list" }, "List background tasks"],
    [{ Action: "send_input", TaskId: "eacf1062-c868-4ece-99d3-6ba021370a37/task-1087", Input: "y\n" }, "Send input to background task-1087"],
    [{ Action: "status" }, "Run manage_task"],
  ];
  for (const [index, [rawInput, expected]] of cases.entries()) {
    const toolCallId = `manage-${index}`;
    await h.update("tool_call", { toolCallId, name: "manage_task", title: "Run manage_task", kind: "other", rawInput, status: "pending" });
    assert.equal(h.events.at(-1).payload.tool.title, expected);
    await h.update("tool_call_update", { toolCallId, status: "completed" });
    assert.equal(h.events.at(-1).payload.tool.title, expected);
  }
  h.view.status = "completed";
  const drawn = h.draw(true);
  for (const [, expected] of cases) assert.ok(drawn.includes(`● ${expected}`), expected);
  assert.match(drawn, /Called 5 tools/);
});

test("Antigravity sleep-and-check polling collapses into one wait row and splits on interruptions", async () => {
  const base = Date.parse("2026-10-23T00:00:00Z");
  const pollCmd = "cd /Users/test/order-space && sleep 9 && date '+%Y-%m-%d %H:%M:%S%z'";
  const cases = [
    {
      name: "17 polling checks collapse into one row",
      steps: Array.from({ length: 17 }, (_, i) => [
        { kind: "command", command: i === 8 ? "sleep 9" : pollCmd, atSec: i * 40 },
        { kind: "manage", rawInput: { Action: "status", TaskId: "sess/task-1087" }, atSec: i * 40 + 20 },
      ]).flat(),
      activeNowSec: 17 * 60,
      activeExpected: "● Waiting for background task-1087 · 17 checks · 17m…",
      expected: ["● Waiting for background task-1087 · 17 checks · 11m"],
      absent: ["sleep 9", "Check background task-1087", "Ran ", "Called "],
    },
    {
      name: "interrupted by read_file",
      steps: [
        { kind: "command", command: pollCmd, atSec: 0 },
        { kind: "manage", rawInput: { Action: "status", TaskId: "sess/task-1087" }, atSec: 10 },
        { kind: "command", command: pollCmd, atSec: 20 },
        { kind: "manage", rawInput: { Action: "status", TaskId: "sess/task-1087" }, atSec: 30 },
        { kind: "read", path: "/repo/src/index.ts", atSec: 35 },
        { kind: "command", command: pollCmd, atSec: 40 },
        { kind: "manage", rawInput: { Action: "status", TaskId: "sess/task-1087" }, atSec: 55 },
      ],
      expected: [
        "● Waiting for background task-1087 · 2 checks · 30s",
        "Read 1 file",
        "● Waiting for background task-1087 · 1 check · 15s",
      ],
      absent: ["Check background task-1087"],
    },
    {
      name: "interrupted by sleep 9 && ls",
      steps: [
        { kind: "command", command: pollCmd, atSec: 0 },
        { kind: "manage", rawInput: { Action: "status", TaskId: "sess/task-1087" }, atSec: 10 },
        { kind: "command", command: "sleep 9 && ls", atSec: 20 },
        { kind: "command", command: pollCmd, atSec: 30 },
        { kind: "manage", rawInput: { Action: "status", TaskId: "sess/task-1087" }, atSec: 42 },
      ],
      expected: [
        "● Waiting for background task-1087 · 1 check · 10s",
        "Ran 1 shell command",
        "sleep 9 && ls",
        "● Waiting for background task-1087 · 1 check · 12s",
      ],
      absent: ["Check background task-1087"],
    },
    {
      name: "interrupted by switching to another task",
      steps: [
        { kind: "command", command: pollCmd, atSec: 0 },
        { kind: "manage", rawInput: { Action: "status", TaskId: "sess/task-1087" }, atSec: 10 },
        { kind: "command", command: pollCmd, atSec: 20 },
        { kind: "manage", rawInput: { Action: "status", TaskId: "sess/task-1087" }, atSec: 30 },
        { kind: "command", command: pollCmd, atSec: 40 },
        { kind: "manage", rawInput: { Action: "status", TaskId: "sess/task-1167" }, atSec: 50 },
      ],
      expected: [
        "● Waiting for background task-1087 · 2 checks · 30s",
        "● Waiting for background task-1167 · 1 check · 10s",
      ],
      absent: ["Check background task-1087", "Check background task-1167"],
    },
    {
      name: "interrupted by switching to list action",
      steps: [
        { kind: "command", command: pollCmd, atSec: 0 },
        { kind: "manage", rawInput: { Action: "status", TaskId: "sess/task-1087" }, atSec: 10 },
        { kind: "manage", rawInput: { Action: "list" }, atSec: 20 },
        { kind: "command", command: pollCmd, atSec: 30 },
        { kind: "manage", rawInput: { Action: "status", TaskId: "sess/task-1087" }, atSec: 45 },
      ],
      expected: [
        "● Waiting for background task-1087 · 1 check · 10s",
        "Called 1 tool",
        "● List background tasks",
        "● Waiting for background task-1087 · 1 check · 15s",
      ],
      absent: ["Check background task-1087"],
    },
  ];

  for (const scenario of cases) {
    let clock = base;
    const h = harness({ receiveTime: () => new Date(clock) });
    await h.adapter.startTurn("turn", []);
    for (const [index, step] of scenario.steps.entries()) {
      clock = base + step.atSec * 1000;
      const toolCallId = `step-${index}`;
      if (step.kind === "command") {
        await h.update("tool_call", { toolCallId, kind: "execute", title: step.command, rawInput: { command: step.command }, status: "pending" });
        await h.update("tool_call_update", { toolCallId, status: "completed" });
      } else if (step.kind === "manage") {
        await h.update("tool_call", { toolCallId, name: "manage_task", title: "Run manage_task", kind: "other", rawInput: step.rawInput, status: "pending" });
        await h.update("tool_call_update", { toolCallId, status: "completed" });
      } else if (step.kind === "read") {
        await h.update("tool_call", { toolCallId, name: "read_file", title: "Running view_file", kind: "read",
          rawInput: { file_path: step.path }, status: "pending" });
        await h.update("tool_call_update", { toolCallId, status: "completed" });
      }
    }
    if (scenario.activeExpected) {
      assert.ok(h.draw(true, base + scenario.activeNowSec * 1000).includes(scenario.activeExpected), `${scenario.name} (active)`);
    }
    await h.adapter.completeTurn({ stopReason: "end_turn" });
    h.view.status = "completed";
    const drawn = h.draw(true, base + 1200 * 1000);
    let cursor = -1;
    for (const line of scenario.expected) {
      const next = drawn.indexOf(line, cursor + 1);
      assert.notEqual(next, -1, `${scenario.name}: missing "${line}" in:\n${drawn}`);
      cursor = next;
    }
    for (const forbidden of scenario.absent) {
      assert.ok(!drawn.includes(forbidden), `${scenario.name}: unexpected "${forbidden}" in:\n${drawn}`);
    }
  }
});

test("Antigravity swarm calls render readable titles, track members in subAgents, split wakeup replies, and trim trailing director notes", async () => {
  const swarmView = createLiveView({ id: "j", executor: "acp",
    request: { prompt: "/swarm Split work across modules.\n\n---- Director note ----\nInternal note." } });
  assert.equal(swarmView.prompt, "/swarm Split work across modules.");

  const h = harness();
  await h.adapter.startTurn("turn", []);
  const runTool = async (id, name, title, rawInput, status = "completed") => {
    await h.update("tool_call", { toolCallId: id, name, title, kind: "other", rawInput, status: "in_progress" });
    await h.update("tool_call_update", { toolCallId: id, status });
  };
  await runTool("t-title", "swarm", "Run swarm", { action: "title", title: "parser rewrite" });
  await runTool("t-add-1", "swarm", "Run swarm", { action: "add", name: "alpha", brief: "Read a.txt\nand report." });
  await runTool("t-add-2", "swarm", "Run swarm", { action: "add", name: "fix", model: "gemini-4-carbon", tasks: ["Fix pkg A", "Fix pkg B"] });
  await runTool("t-add-fail", "swarm", "Run swarm", { action: "add", name: "bad", brief: "Fails" }, "failed");
  await runTool("t-model-w", "swarm", "Run swarm", { action: "model", name: "alpha", model: "gemini-4-neon" });
  await runTool("t-model-c", "swarm", "Run swarm", { action: "model", model: "gemini-4-neon" });
  await runTool("t-status", "swarm", "Run swarm", { action: "status" });
  await runTool("t-fallback", "swarm", "Run swarm", { action: "unknown" });

  // First wakeup interim text before board reads.
  await h.update("agent_message_chunk", { content: { type: "text", text: "Started workers.\n\nRun /swarm board to inspect." } });
  assert.equal(h.view.subAgents.map((a) => `${a.path}:${a.status}`).join(","), "swarm/alpha:started,swarm/fix-1:started,swarm/fix-2:started");
  assert.match(h.draw(true), /⇢ swarm\/alpha · running · Read a\.txt and report\./);
  assert.match(h.draw(true), /model → gemini-4-neon/);
  assert.match(h.draw(true), /⇢ swarm\/fix-1 · running · \[gemini-4-carbon\] Fix pkg A/);

  await runTool("t-read", "read_board", "Run read_board", { since: 2 });
  await runTool("t-kill", "swarm", "Run swarm", { action: "kill", name: "fix" });
  await runTool("t-wait", "swarm_wait", "Run swarm_wait", { since: 4 });
  await runTool("t-post", "post_message", "Run post_message", { text: "[done] sum=42" });
  await h.update("agent_message_chunk", { content: { type: "text", text: "FINAL_SUM=42" } });

  const terminal = await h.adapter.completeTurn({ stopReason: "end_turn" });
  const assistantMessages = terminal.finalMessages.filter((m) => m.role === "assistant");
  assert.deepEqual(assistantMessages.map((m) => m.text), ["Started workers.\n\nRun /swarm board to inspect.", "FINAL_SUM=42"]);
  assert.equal(h.view.lastMessage.text, "FINAL_SUM=42");
  assert.deepEqual(h.view.subAgents.map((a) => [a.path, a.status, a.lastActivity ?? null]), [
    ["swarm/alpha", "completed", "model → gemini-4-neon"],
    ["swarm/fix-1", "completed", "killed"],
    ["swarm/fix-2", "completed", "killed"],
  ]);

  h.view.status = "completed";
  const drawn = h.draw(true);
  for (const expected of [
    "● Swarm title: parser rewrite",
    "● Swarm add bad: Fails",
    "● Swarm model coordinator → gemini-4-neon",
    "● Swarm status",
    "● Run swarm",
    "● Read board since #2",
    "● Wait on board after #4",
    "● Post: [done] sum=42",
    "⇢ swarm/alpha · done",
    "⇢ swarm/fix-1 · done",
    "FINAL_SUM=42",
  ]) {
    assert.ok(drawn.includes(expected), `missing "${expected}" in:\n${drawn}`);
  }
  assert.doesNotMatch(drawn, /● Swarm add alpha/);

  // Cancelled turn marks remaining swarm members as failed/interrupted.
  const h2 = harness();
  await h2.adapter.startTurn("turn-2", []);
  await h2.update("tool_call", { toolCallId: "a1", name: "swarm", title: "Run swarm", kind: "other",
    rawInput: { action: "add", name: "worker", n: 2, brief: "Do work" }, status: "completed" });
  await h2.adapter.completeTurn({ stopReason: "cancelled" });
  assert.deepEqual(h2.view.subAgents.map((a) => [a.path, a.status]), [["swarm/worker-1", "interrupted"], ["swarm/worker-2", "interrupted"]]);
  assert.match(h2.draw(true), /⇢ swarm\/worker-1 · failed/);
});
