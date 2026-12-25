import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { handleTask, resolveTaskExecutor } from "../plugins/codex/scripts/codex-companion.mjs";
import { runAcpTurn } from "../plugins/codex/scripts/lib/acp.mjs";
import { commitDirectorEvents, directorEvent, DirectorPublisher } from "../plugins/codex/scripts/lib/director-delivery.mjs";
import { AcpExecutorJobPort } from "../plugins/codex/scripts/lib/executors/acp-driver.mjs";
import { readJobFile, resolveJobFile, upsertJob, writeJobFile } from "../plugins/codex/scripts/lib/state.mjs";
import { questionText } from "../plugins/codex/scripts/lib/job-event-model.mjs";
import { runTrackedJob } from "../plugins/codex/scripts/lib/tracked-jobs.mjs";
import { BROKER_READY_MS, initGitRepo, isolateTestEnvironment, makeTempDir, run } from "./helpers.mjs";

function portFixture(options = {}) {
  const job = { id: "round-one", executor: "acp", sessionId: "director", workspaceRoot: "/tmp" };
  const port = new AcpExecutorJobPort({ job, env: { HOME: "/tmp/parity-home" }, ...options });
  const events = [], pushes = [];
  port.runtime = { record: async (event) => events.push(event) };
  port.director = { publish: (job, type, payload) => pushes.push({ job, type, payload }) };
  port.initializeResponse = { agentInfo: { name: "Antigravity ACP Server" } };
  port.sessionId = "session";
  port.adapter = port.createAdapter(job);
  port.adapter.bindSession(port.sessionId);
  port.activeTurn = { turnId: "turn", accepting: true, messages: [] };
  port.adapter.turnId = "turn";
  return { port, events, pushes };
}

const permission = (toolCallId, options = [{ optionId: "first", name: "First", kind: "allow_once" },
  { optionId: "second", name: "Second", kind: "allow_once" }]) =>
  ({ toolCall: { toolCallId, title: "Which source?" }, options });

function piFixture(t) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { port, pushes } = portFixture({ env: { CODEX_PI_MODEL_STALL_TIMEOUT_MS: "20" } });
  port.initializeResponse = { agentInfo: { name: "pi-acp" } };
  port.activeTurn = null;
  port.exitPromise = new Promise(() => {});
  let finish;
  port.connection = { prompt: () => new Promise(resolve => { finish = stopReason => resolve({ stopReason }); }),
    cancel: t.mock.fn(async () => finish("cancelled")) };
  const update = payload => port.acceptSessionUpdate({ sessionId: port.sessionId, update: payload });
  return { port, pushes, update, finish: () => finish("end_turn") };
}

test("Pi model silence after progress fails the job and notifies the director once", async (t) => {
  const { port, pushes, update } = piFixture(t);
  t.mock.method(AcpExecutorJobPort, "open", async () => port);
  port.startSession = async () => ({ sessionId: port.sessionId });
  port.runtime.close = async () => {};
  const failed = assert.rejects(runAcpTurn("/tmp", { prompt: "work" }), { code: "PI_MODEL_STALL_TIMEOUT" });
  await new Promise(setImmediate);
  t.mock.timers.tick(15);
  await update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } });
  t.mock.timers.tick(15);
  await update({ sessionUpdate: "tool_call", toolCallId: "stream", status: "pending", title: "bash" });
  t.mock.timers.tick(15);
  await update({ sessionUpdate: "tool_call_update", toolCallId: "stream", status: "pending", rawInput: { partialArgs: "{" } });
  t.mock.timers.tick(15);
  await update({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "continue" } });
  assert.equal(port.activeTurn.error, null);
  await update({ sessionUpdate: "usage_update", used: 100, size: 1000 });
  t.mock.timers.tick(5);
  assert.equal(port.activeTurn.error?.code, "PI_MODEL_STALL_TIMEOUT");
  await failed;
  assert.equal(port.connection.cancel.mock.callCount(), 1);
  assert.deepEqual(pushes.map(push => push.type), ["job.failed"]);
  assert.match(pushes[0].job.errorMessage, /Pi model wait timed out after 0.02s without progress/);
  assert.equal(port.closed, true);
});

test("Pi pauses the model clock until all tools and pending answers finish", async (t) => {
  const { port, update } = piFixture(t);
  const turn = await port.startTurn({ sessionId: port.sessionId, prompt: [] });
  for (const toolCallId of ["a", 2]) {
    await update({ sessionUpdate: "tool_call", toolCallId, kind: "execute", title: "bash", status: "in_progress" });
  }
  await update({ sessionUpdate: "tool_call_update", toolCallId: "a", status: "failed" });
  t.mock.timers.tick(100);
  await update({ sessionUpdate: "tool_call_update", toolCallId: "2", status: "cancelled" });
  const question = port.createElicitation({ message: "Choose", requestedSchema: { type: "object", properties: {} } });
  t.mock.timers.tick(100);
  await port.answerQuestion({ requestId: port.questions.keys().next().value, action: "decline" });
  await question;
  const approval = port.requestPermission(permission("c"));
  await new Promise(setImmediate);
  t.mock.timers.tick(100);
  await port.answerPermission({ requestId: port.permissions.keys().next().value, outcome: "selected", optionId: "first" });
  await approval;
  assert.equal(port.connection.cancel.mock.callCount(), 0);
  t.mock.timers.tick(20);
  assert.equal(port.activeTurn.error?.code, "PI_MODEL_STALL_TIMEOUT");
  await assert.rejects(turn.done, { code: "PI_MODEL_STALL_TIMEOUT" });
});

test("clearing a stale question resumes the current Pi model wait", async (t) => {
  const { port } = piFixture(t);
  port.inputTimeoutMs = 50;
  const stale = port.createElicitation({ message: "Choose", requestedSchema: { type: "object", properties: {} } });
  const turn = await port.startTurn({ sessionId: port.sessionId, prompt: [] });
  t.mock.timers.tick(50);
  assert.equal((await stale).action, "cancel");
  await new Promise(setImmediate);
  assert.equal(port.activeTurn.error, null);
  t.mock.timers.tick(20);
  await assert.rejects(turn.done, { code: "PI_MODEL_STALL_TIMEOUT" });
});

test("Pi stops timing when the prompt returns, even while the last update drains", async (t) => {
  const { port, update, finish } = piFixture(t);
  const turn = await port.startTurn({ sessionId: port.sessionId, prompt: [] });
  await update({ sessionUpdate: "tool_call", toolCallId: "bash", status: "in_progress", title: "bash" });
  t.mock.timers.tick(100);
  await update({ sessionUpdate: "tool_call_update", toolCallId: "bash", status: "completed" });
  let release;
  port.updateTail = new Promise(resolve => { release = resolve; });
  finish();
  await new Promise(setImmediate);
  t.mock.timers.tick(100);
  release();
  assert.equal((await turn.done).status, "completed");
  assert.equal(port.connection.cancel.mock.callCount(), 0);
});

test("Pi model wait is bounded, can be disabled and does not apply to other agents", async (t) => {
  const { port, finish } = piFixture(t);
  for (const [value, expected, name = "pi-acp"] of [
    ["0", undefined], ["-1", undefined], ["", 420_000], ["  ", 420_000], ["invalid", 420_000], ["Infinity", 420_000],
    ["0.1", 1], ["3000000000", 2_147_483_647], ["1", undefined, "freehand"]
  ]) {
    port.initializeResponse.agentInfo.name = name;
    port.env.CODEX_PI_MODEL_STALL_TIMEOUT_MS = value;
    const turn = await port.startTurn({ sessionId: port.sessionId, prompt: [] });
    assert.equal(port.activeTurn.piWait?.ms, expected, `${name}: ${value}`);
    t.mock.timers.tick((expected ?? 420_000) - 1);
    finish();
    assert.equal((await turn.done).status, "completed");
  }
});

test("manual Pi cancellation keeps its own deadline and cancelled status", async (t) => {
  const { port } = piFixture(t);
  const turn = await port.startTurn({ sessionId: port.sessionId, prompt: [] });
  const cancelled = port.cancelJob({ sessionId: port.sessionId, turnId: turn.turnId, timeoutMs: port.cancelTimeoutMs });
  t.mock.timers.tick(100);
  assert.equal((await cancelled).status, "cancelled");
  assert.equal(port.connection.cancel.mock.callCount(), 1);
});

test("agy interactions wait for the director under allow-once, with canonical question lifecycle", async () => {
  const { port, events, pushes } = portFixture({ permissionPolicy: "allow-once" });
  const reply = port.requestPermission(permission("interaction_12345678"));
  await new Promise(setImmediate);
  const [pending] = port.permissions.values();
  assert.ok(pending.timer);
  assert.equal(port.liveStatus().questions[0].message, "Which source?");
  assert.ok(port.liveStatus().questions[0].expiresAt > Date.now());
  assert.equal(events.filter((event) => event.type === "question.opened").length, 1);
  assert.equal(pushes.find((event) => event.type === "question.opened").payload.message, "Which source?");
  assert.equal(events.some((event) => event.type === "permission.resolved"), false);
  await port.answerPermission({ requestId: pending.requestId, outcome: "selected", optionId: "second" });
  assert.deepEqual(await reply, { outcome: { outcome: "selected", optionId: "second" } });
  assert.ok(events.some((event) => event.type === "question.closed"));
  assert.equal(port.liveStatus().questions.length, 0);
  assert.deepEqual(await port.requestPermission(permission("normal-tool")), { outcome: { outcome: "selected", optionId: "first" } });
});

test("ACP question and permission expiration cancel pending requests and fail the active turn", async () => {
  for (const kind of ["question", "permission", "interaction"]) {
    const { port, events, pushes } = portFixture({ permissionPolicy: "ask", inputTimeoutMs: 10 });
    let cancels = 0;
    port.connection = { cancel: async () => { cancels++; } };
    const reply = kind === "question" ? port.createElicitation({ message: "Choose", requestedSchema: {
      type: "object", properties: { choice: { type: "string", enum: ["first", "second"] } } } })
      : port.requestPermission(permission(kind === "interaction" ? "interaction_abcdef01" : "ordinary"));
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.deepEqual(await reply, kind === "question" ? { action: "cancel" } : { outcome: { outcome: "cancelled" } });
    assert.equal(cancels, 1);
    assert.match(port.activeTurn.error.message, /timed out/);
    assert.equal(port.questions.size + port.permissions.size, 0);
    assert.ok(pushes.some((event) => event.type === "question.expired"));
    assert.ok(events.some((event) => event.type === (kind === "question" ? "question.closed" : "permission.resolved")));
  }
});

test("an input timeout fails the job and closes an agent whose prompt ignores cancellation", { timeout: BROKER_READY_MS }, async (t) => {
  isolateTestEnvironment(t);
  const cwd = fs.realpathSync(makeTempDir());
  const recording = path.join(cwd, "protocol.jsonl"), pidFile = path.join(cwd, "agent.pid");
  const job = { id: "stuck-question", executor: "acp", workspaceRoot: cwd, sessionId: "director",
    status: "running", pid: process.pid, createdAt: new Date().toISOString() };
  writeJobFile(cwd, job.id, job);
  upsertJob(cwd, job);
  t.after(() => {
    if (fs.existsSync(pidFile)) {
      try { process.kill(Number(fs.readFileSync(pidFile, "utf8")), "SIGKILL"); }
      catch (error) { if (error.code !== "ESRCH") throw error; }
    }
  });
  const events = [];
  await assert.rejects(runTrackedJob(job, () => runAcpTurn(cwd, { jobId: job.id, command: process.execPath,
    args: [fileURLToPath(new URL("./fake-acp-agent.mjs", import.meta.url))],
    env: { ...process.env, ACP_FAKE_RECORDING: recording, ACP_FAKE_PID_FILE: pidFile },
    prompt: "question-cancel-hang", inputTimeoutMs: 10, cancelTimeoutMs: 20,
    onExecutorEvent: event => events.push(event) })), error => error.code === "INPUT_TIMEOUT");
  assert.equal(readJobFile(resolveJobFile(cwd, job.id)).status, "failed");
  const failed = events.filter(event => event.type === "job.failed");
  assert.equal(failed.length, 1);
  assert.equal(failed[0].payload.reason.backendCode, "INPUT_TIMEOUT");
  assert.match(fs.readFileSync(recording, "utf8"), /"method":"session\/cancel"/);
  assert.throws(() => process.kill(Number(fs.readFileSync(pidFile, "utf8")), 0), { code: "ESRCH" });
});

test("ACP notifications retain unacknowledged notes and publish under the current queued job", async () => {
  const { port, events, pushes } = portFixture();
  const first = await port.notifyDirector("Need a decision now.");
  assert.equal(port.liveStatus().notifications[0].id, first.notificationId);
  assert.equal(events.at(-1).type, "director.notified");
  assert.deepEqual(port.ackNotifications([first.notificationId]), { remaining: 0 });
  port.job = { ...port.job, id: "round-two" };
  port.adapter = port.createAdapter(port.job);
  port.adapter.bindSession(port.sessionId);
  await port.notifyDirector("The next round needs a decision.");
  assert.equal(pushes.at(-1).job.id, "round-two");
  await assert.rejects(port.notifyDirector("x".repeat(401)), /400/);
});

test("ACP live status removes a note after its delayed director receipt", async (t) => {
  isolateTestEnvironment(t);
  const { port } = portFixture();
  port.director = new DirectorPublisher();

  const delivered = await port.notifyDirector("First note.");
  const pending = await port.notifyDirector("Second note.");
  assert.deepEqual(port.liveStatus().notifications.map((note) => note.id),
    [delivered.notificationId, pending.notificationId]);

  const event = directorEvent(port.job, "director.notified", delivered);
  await commitDirectorEvents([event], "channel");

  assert.deepEqual(port.liveStatus().notifications.map((note) => note.id), [pending.notificationId]);
});

test("the shell question uses the existing answer path and keeps free text and a note", async () => {
  const { port, events } = portFixture();
  const reply = port.askDirector("Which source?", ["First", "Second"]);
  const [pending] = port.questions.values();
  assert.equal(events[0].source.method, "executor/ask-director");
  assert.deepEqual(port.liveStatus().questions[0].questions[0].options.map(option => option.label), ["First", "Second"]);
  await port.answerQuestion({ requestId: pending.requestId, action: "accept", values: { answer: { answers: ["Use another source", "user_note: First is stale"] } } });
  assert.deepEqual(await reply, { answer: "Use another source\nuser_note: First is stale" });
  assert.ok(events.some(event => event.type === "question.closed"));
  const cancelled = port.askDirector("Try again?", ["A", "B"]);
  await port.cancelPending();
  await assert.rejects(cancelled, /cancelled/);
});

test("an agy form answer sends the option value and the note in its other field", async () => {
  const { port } = portFixture();
  const reply = port.createElicitation({ message: "Which?", requestedSchema: { type: "object", properties: {
    q1: { type: "string", oneOf: [{ const: "1", title: "A (Recommended)" }, { const: "2", title: "B" }] },
    q1_other: { type: "string", title: "Other" } } } });
  const [pending] = port.questions.values();
  await port.answerQuestion({ requestId: pending.requestId, action: "accept",
    values: { q1: { answers: ["A (Recommended)"] }, q1_other: { answers: ["keep the old path"] } } });
  assert.deepEqual(await reply, { action: "accept", content: { q1: "1", q1_other: "keep the old path" } });
});

// A claude-agent-acp AskUserQuestion form, as `askUserQuestionsToCreateRequest`
// builds it (dist/elicitation.js): field ids are `question_<n>` with a
// `question_<n>_custom` companion, a lone question's text is carried only by
// `message`, and multi-select options live under `items.anyOf`.
function askUserQuestionForm(questions) {
  return { mode: "form", sessionId: "session", toolCallId: "toolu_question",
    message: questions.length === 1 ? questions[0].question : "Please answer the following questions.",
    requestedSchema: { type: "object", properties: Object.fromEntries(questions.flatMap((question, index) => {
      const options = question.options.map((option) => ({ const: option.label, title: option.label,
        ...(option.description ? { description: option.description } : {}) }));
      // A lone question's text is left to `message`; each field of a multi-question form repeats it.
      const description = questions.length === 1 ? {} : { description: question.question };
      return [
        [`question_${index}`, question.multiSelect
          ? { type: "array", title: question.header, ...description, items: { anyOf: options } }
          : { type: "string", title: question.header, ...description, oneOf: options }],
        [`question_${index}_custom`, { type: "string", title: "Other", description: question.multiSelect
          ? "Type your own answer to add to your selection above (optional)."
          : "Type your own answer, or add a note to the option you chose above (optional)." }]
      ];
    })) } };
}

test("claude-agent-acp questions reach the director with the full text, options and descriptions", async () => {
  const cases = [
    { name: "one single-select question", questions: [{ question: "Which library should we use for date formatting?",
      header: "Library", options: [{ label: "date-fns", description: "Tree-shakeable and small" },
        { label: "Luxon", description: "Bundles time zones" }] }] },
    { name: "several questions", questions: [
      { question: "Which package manager?", header: "Manager", options: [{ label: "npm", description: "Ships with Node" },
        { label: "pnpm", description: "Shares one store" }] },
      { question: "Which test runner?", header: "Tests", options: [{ label: "node:test", description: "Built in" },
        { label: "Vitest", description: "Watch mode" }] }] },
    { name: "one multi-select question", questions: [{ question: "Which features do you want to enable?",
      header: "Features", multiSelect: true, options: [{ label: "Lint", description: "Static checks" },
        { label: "Coverage", description: "Line coverage" }] }] }
  ];
  for (const { name, questions } of cases) {
    const { port, events } = portFixture();
    const reply = port.createElicitation(askUserQuestionForm(questions));
    const [pending] = port.questions.values();
    const opened = events.find((event) => event.type === "question.opened");
    const text = questionText(opened.payload.fields, opened.payload.message, Infinity);
    for (const question of questions) {
      assert.ok(text.includes(question.question), `${name}: the question text is missing from: ${text}`);
      for (const option of question.options) {
        assert.ok(text.includes(option.label), `${name}: option ${option.label} is missing from: ${text}`);
        assert.ok(text.includes(option.description), `${name}: option ${option.label} lost its description in: ${text}`);
      }
    }
    await port.answerQuestion({ requestId: pending.requestId, action: "accept", values: {} });
    await reply;
  }
});

test("agy session scope keeps additional roots and HOME and names the shell directory", () => {
  const { port } = portFixture();
  const params = port.sessionRequest({ cwd: "/tmp/task", additionalDirectories: ["/tmp/extra"] }).params;
  assert.ok(params.additionalDirectories.includes("/tmp/parity-home"));
  assert.ok(params.additionalDirectories.includes("/tmp/extra"));
  assert.match(params._meta.antigravity.systemPrompt.append, /primary working directory is \/tmp\/task\. Explicitly change to that directory/);
});

test("thread executor resolution preserves Codex and complete ACP launch identity", (t) => {
  isolateTestEnvironment(t);
  const cwd = makeTempDir();
  for (const executor of ["codex", "acp"]) {
    const request = { executor, executorPreset: executor === "acp" ? "dsh" : "codex",
      executorCommand: "/custom/dsh", executorArgs: ["--profile", "acp"] };
    const job = { id: executor, workspaceRoot: cwd, threadId: executor + "-thread", executor, request };
    upsertJob(cwd, job);
    writeJobFile(cwd, job.id, job);
    const resolved = resolveTaskExecutor(cwd, job.threadId, {});
    assert.equal(resolved.executor, executor);
    assert.deepEqual(resolved.previous.executorArgs, request.executorArgs);
    assert.throws(() => resolveTaskExecutor(cwd, job.threadId, { "executor-preset": "agy" }), /belongs to executor/);
  }
});

test("legacy custom ACP launchers have unknown presets, distinct from explicit generic ACP", (t) => {
  isolateTestEnvironment(t);
  const cwd = makeTempDir();
  for (const recorded of [undefined, "agy", "acp"]) {
    const request = { executorCommand: "/custom/my-launcher", executorArgs: ["--custom"],
      ...(recorded ? { executorPreset: recorded } : {}) };
    const job = { id: `old-${recorded}`, executor: "acp", workspaceRoot: cwd,
      threadId: `thread-${recorded}`, request };
    upsertJob(cwd, job);
    writeJobFile(cwd, job.id, job);
    if (!recorded) assert.equal(resolveTaskExecutor(cwd, job.threadId, {}).preset, null);
    for (const alias of ["agy", "antigravity"]) {
      const options = { "executor-preset": alias, "executor-command": request.executorCommand,
        "executor-args": JSON.stringify(request.executorArgs) };
      if (recorded === "acp") assert.throws(() => resolveTaskExecutor(cwd, job.threadId, options), /belongs to executor "acp"/);
      else {
        const resolved = resolveTaskExecutor(cwd, job.threadId, options);
        assert.equal(resolved.preset, "antigravity");
        assert.deepEqual(resolved.previous, request);
      }
    }
  }
});

test("cca continue re-applies the thread's latest confirmed effort while other executors keep null", async (t) => {
  isolateTestEnvironment(t);
  t.mock.method(childProcess, "spawn", () => {
    const worker = Object.assign(new EventEmitter(), { pid: process.pid, unref() {} });
    process.nextTick(() => worker.emit("spawn"));
    return worker;
  });
  syncBuiltinESMExports();
  let output = "";
  t.mock.method(console, "log", (text) => { output = String(text); });
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  const cases = [
    {
      name: "cca restores latest confirmed effort over older and unconfirmed rounds",
      jobs: [
        { id: "cca-1", updatedAt: "2026-11-24T01:00:00Z", executorEffort: "max", request: { executorPreset: "cca", executorCommand: "/bin/cc-acp", executorArgs: [] } },
        { id: "cca-2", updatedAt: "2026-11-24T02:00:00Z", executorEffort: "low", request: { executorPreset: "cca", executorCommand: "/bin/cc-acp", executorArgs: [] } },
        { id: "cca-3", updatedAt: "2026-11-24T03:00:00Z", request: { executorPreset: "cca", executorCommand: "/bin/cc-acp", executorArgs: [], executorEffort: "high" } }
      ],
      expected: "low"
    },
    {
      name: "cca explicit effort overrides restored effort",
      jobs: [
        { id: "cca-ov", updatedAt: "2026-11-24T01:00:00Z", executorEffort: "max", request: { executorPreset: "cca", executorCommand: "/bin/cc-acp", executorArgs: [] } }
      ],
      extraArgs: ["--executor-effort", "medium"],
      expected: "medium"
    },
    {
      name: "cca ignores unconfirmed request effort when no confirmed effort exists",
      jobs: [
        { id: "cca-unconfirmed", updatedAt: "2026-11-24T01:00:00Z", request: { executorPreset: "cca", executorCommand: "/bin/cc-acp", executorArgs: [], executorEffort: "xhigh" } }
      ],
      expected: null
    },
    {
      name: "dsh continue keeps null effort",
      jobs: [
        { id: "dsh-1", updatedAt: "2026-11-24T01:00:00Z", executorEffort: "high", request: { executorPreset: "dsh", executorCommand: "/bin/dsh", executorArgs: ["--profile", "acp"] } }
      ],
      expected: null
    },
    {
      name: "agy continue keeps null effort",
      jobs: [
        { id: "agy-1", updatedAt: "2026-11-24T01:00:00Z", executorEffort: "medium", request: { executorPreset: "agy", executorCommand: "/bin/agy", executorArgs: ["acp"] } }
      ],
      expected: null
    },
    {
      name: "generic acp continue keeps null effort",
      jobs: [
        { id: "acp-1", updatedAt: "2026-11-24T01:00:00Z", executorEffort: "high", request: { executorPreset: "acp", executorCommand: "/bin/cc-acp", executorArgs: [] } }
      ],
      expected: null
    }
  ];

  for (const row of cases) {
    const cwd = makeTempDir();
    const threadId = `thread-${row.jobs[0].id}`;
    for (const seed of row.jobs) {
      const job = { ...seed, workspaceRoot: cwd, executor: "acp", threadId, executorSessionId: threadId, status: "completed" };
      upsertJob(cwd, job);
      writeJobFile(cwd, job.id, job);
    }
    output = "";
    await handleTask(["--cwd", cwd, "--thread", threadId, "--background", "--json", ...(row.extraArgs ?? []), "continue"]);
    const { jobId } = JSON.parse(output);
    const queued = readJobFile(resolveJobFile(cwd, jobId));
    assert.equal(queued.request.executorEffort, row.expected, row.name);
  }
});
