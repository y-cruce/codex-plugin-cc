import test from "node:test";
import assert from "node:assert/strict";

import { desktopPaneBody } from "../plugins/codex/hooks/task-pane/desktop-pane.ts";
import { registerTaskPane } from "../plugins/codex/hooks/task-pane/register.ts";
import { PANE_USER_PREFIX } from "../plugins/codex/hooks/live-tool-row/view.ts";

function fakeUi() {
  const mk = (type) => (props = {}) => {
    const { children, ...rest } = props;
    const list = children === undefined ? [] : Array.isArray(children) ? children : [children];
    return { type, props: rest, children: list };
  };
  return {
    Box: mk("Box"),
    Text: mk("Text"),
    Button: mk("Button"),
    Markdown: mk("Markdown"),
    Input: mk("Input"),
    Code: mk("Code"),
  };
}

function collect(node, pred, out = []) {
  if (!node || typeof node === "string") return out;
  if (pred(node)) out.push(node);
  for (const child of node.children ?? []) collect(child, pred, out);
  return out;
}

function textOf(node) {
  if (node == null) return "";
  if (typeof node === "string") return node;
  if (node.type === "Markdown") return node.props.text ?? "";
  return (node.children ?? []).map(textOf).join("");
}

function sampleView(overrides = {}) {
  const startedAt = "2026-12-10T01:00:00Z";
  return {
    schemaVersion: 1,
    recordId: "rec-1",
    jobId: "job-1",
    label: "Fix flushPush dedupe",
    activitySummary: "Running regression tests",
    status: "running",
    startedAt,
    endedAt: null,
    threadId: "thr-1",
    turnId: "turn-1",
    activeRoundId: "job-1",
    latestRoundId: "job-1",
    executor: { kind: "acp", label: "Freehand" },
    activeCommands: [],
    lastMessage: { kind: "assistant", text: "Updated `register.ts`.\n\n| File | Status |\n| --- | --- |\n| register.ts | fixed |", at: "2026-12-10T01:01:00Z" },
    thinkingSince: null,
    compactingSince: null,
    files: [],
    usage: { inputTokens: 1200, outputTokens: 340, cachedInputTokens: 0, complete: false, contextUsed: 48000, contextSize: 200000 },
    pendingQuestion: null,
    plan: {
      entries: [
        { content: "Reproduce duplicate push", status: "completed" },
        { content: "Fix dedupe and add test", status: "in_progress" },
        { content: "Verify full suite", status: "pending" },
      ],
      markdown: null,
    },
    prompt: "Line 1\nLine 2\nLine 3\nLine 4\nLine 5\nLine 6\nLine 7\nLine 8",
    queuedPrompts: [{ seq: "9", text: `${PANE_USER_PREFIX}\nCheck git status after tests` }],
    rounds: [
      {
        jobId: "job-1",
        sessionId: "s1",
        prompt: "Line 1\nLine 2\nLine 3\nLine 4\nLine 5\nLine 6\nLine 7\nLine 8",
        executorTurnIds: ["turn-1"],
        firstSeq: "1",
        lastSeq: "6",
        usage: { inputTokens: 1200, outputTokens: 340, cachedInputTokens: 0, complete: false },
        result: null,
        status: "running",
        startedAt,
        endedAt: null,
      },
    ],
    history: { committedSeq: "6", continuity: "complete" },
    tail: [
      { seq: "2", at: "2026-12-10T01:00:10Z", type: "fileChange.completed", text: "edit", files: [{ path: "plugins/codex/hooks/task-pane/register.ts", kind: "update", additions: 14, deletions: 3 }] },
      { seq: "3", at: "2026-12-10T01:00:20Z", type: "command.completed", text: "$ git diff --stat", exitCode: 0, durationMs: 200 },
      { seq: "4", at: "2026-12-10T01:00:30Z", type: "command.completed", text: "$ npm test -- tests/task-pane-push.test.mjs", exitCode: 1, durationMs: 1800 },
      { seq: "5", at: "2026-12-10T01:00:40Z", type: "control.message.updated", text: "director → steer: Also cover release timeout" },
      { seq: "6", at: "2026-12-10T01:01:00Z", type: "message.completed", text: "assistant: Updated `register.ts`.", from: "0" },
    ],
    ...overrides,
  };
}

test("desktopPaneBody renders empty, running, completed states with compact native structure", () => {
  const ui = fakeUi();
  const now = Date.parse("2026-12-10T01:01:30Z");

  // Empty state: single line, no card border/background.
  const empty = desktopPaneBody(ui, { threads: [], now, selected: null, onSelect: () => {} });
  assert.equal(textOf(empty), "No tasks dispatched from this session yet.");
  assert.equal(collect(empty, (n) => n.props.borderStyle).length, 0);

  // Running state: bubbles collapse >6 lines, borderless tool fold & plan, single-line composer with ↑.
  const expanded = new Set();
  const fold = { isOpen: (k) => expanded.has(k), toggle: (k) => { expanded.has(k) ? expanded.delete(k) : expanded.add(k); } };
  const running = sampleView({ queuedCount: 1 });
  const waitingTask = sampleView({ recordId: "rec-2", jobId: "job-2", label: "Need approval", status: "waiting-for-answer", executor: { kind: "codex", label: "Codex" } });
  const failedTask = sampleView({ recordId: "rec-3", jobId: "job-3", label: "Worktree check", status: "failed", activeRoundId: null, endedAt: "2026-12-10T01:00:50Z" });
  const composer = { Input: ui.Input, key: "codex_input_rec-1_0", value: "", onInput: () => {}, onSubmit: () => {} };

  const tree = desktopPaneBody(ui, {
    threads: [running, waitingTask, failedTask],
    now,
    selected: "rec-1",
    onSelect: () => {},
    fold,
    composer,
  });

  const allText = textOf(tree);
  assert.doesNotMatch(allText, /────|❯|◆|◇|✻/);
  assert.equal(collect(tree, (n) => n.props.backgroundColor === "rgb(80,80,80)" || n.props.color === "cyan").length, 0);
  // Brief > 6 lines starts collapsed with Show more and expands on toggle.
  const showMore = collect(tree, (n) => n.type === "Button" && n.props.label === "Show more")[0];
  assert.ok(showMore);
  assert.equal(allText.includes("Line 8"), false);
  showMore.props.onPress();
  const afterExpand = desktopPaneBody(ui, { threads: [running, waitingTask, failedTask], now, selected: "rec-1", onSelect: () => {}, fold, composer });
  assert.equal(textOf(afterExpand).includes("Line 8"), true);
  assert.ok(collect(afterExpand, (n) => n.type === "Button" && n.props.label === "Show less")[0]);

  // Bubble uses userMessageBackground; no outer borders on folds/plan/composer.
  assert.ok(collect(tree, (n) => n.type === "Box" && n.props.backgroundColor === "userMessageBackground").length >= 2);
  assert.equal(collect(tree, (n) => n.props.borderStyle).length, 0);

  // Composer: single-line native Input with ↑ submitLabel, no Queue/Interrupt buttons.
  const inputs = collect(tree, (n) => n.type === "Input");
  assert.equal(inputs.length, 1);
  assert.equal(inputs[0].props.rows, 1);
  assert.equal(inputs[0].props.submitLabel, "↑");
  assert.equal(inputs[0].props.placeholder, "Steer this task…");
  assert.equal(collect(tree, (n) => n.type === "Button" && (n.props.key?.startsWith("codex_act_") || /^(queue|interrupt)$/i.test(n.props.label ?? ""))).length, 0);

  // Task list: only failed and waiting carry colored status text; running status text stays dim.
  const taskBtns = collect(tree, (n) => n.type === "Button" && n.props.key?.startsWith("codex_tab_"));
  assert.equal(taskBtns.length, 3);
  assert.equal(collect(taskBtns[0], (n) => n.type === "Text" && n.props.color).length, 0);
  assert.ok(collect(taskBtns[1], (n) => n.type === "Text" && n.props.color === "warning" && textOf(n) === "waiting")[0]);
  assert.ok(collect(taskBtns[2], (n) => n.type === "Text" && n.props.color === "error" && textOf(n) === "failed")[0]);

  // Pending question renders at the very end of the trace, after thinking and queued prompts.
  const waitingWithAll = sampleView({
    status: "waiting-for-answer",
    thinkingSince: "2026-12-10T01:01:10Z",
    plan: null,
    pendingQuestion: {
      requestId: "req-1",
      text: "Proceed with cleanup?",
      openedAt: "2026-12-10T01:01:20Z",
      expiresAt: "2026-12-10T01:06:20Z",
    },
  });
  const waitingTree = desktopPaneBody(ui, { threads: [waitingWithAll], now, selected: "rec-1", onSelect: () => {} });
  const traceChildren = waitingTree.children[0].children;
  const lastTraceText = textOf(traceChildren.at(-1));
  assert.match(lastTraceText, /Waiting for answer/);
  assert.match(lastTraceText, /Proceed with cleanup\?/);
  const fullTraceText = textOf(waitingTree.children[0]);
  assert.ok(fullTraceText.indexOf("Thinking") < fullTraceText.indexOf("Check git status after tests"));
  assert.ok(fullTraceText.indexOf("Check git status after tests") < fullTraceText.indexOf("Waiting for answer"));

  // Completed state: hides status bar and switches placeholder to new round while keeping ↑.
  const done = sampleView({ status: "completed", activeRoundId: null, endedAt: "2026-12-10T01:01:20Z", activitySummary: "Should not appear" });
  const doneTree = desktopPaneBody(ui, { threads: [done], now, selected: "rec-1", onSelect: () => {}, composer });
  assert.equal(textOf(doneTree).includes("Should not appear"), false);
  const doneInput = collect(doneTree, (n) => n.type === "Input")[0];
  assert.equal(doneInput.props.submitLabel, "↑");
  assert.equal(doneInput.props.placeholder, "Start a new round in this thread…");
});

test("registerTaskPane routes e.surface === 'desktop' to desktopPaneBody without redrawing on typing", () => {
  const hooks = new Map();
  registerTaskPane((event, matcher, cb) => {
    const key = typeof matcher === "function" ? event : `${event}:${matcher?.component ?? ""}`;
    hooks.set(key, typeof matcher === "function" ? matcher : cb);
  }, new Set(), undefined, false);

  const ui = fakeUi();
  let invalidations = 0;
  const $ = {
    ui: {
      resolve: () => ui,
      invalidate: () => { invalidations += 1; },
      scroll: () => Promise.resolve({}),
      focus: () => Promise.resolve({}),
    },
  };
  const render = hooks.get("ui.render:Pane");
  assert.ok(render);

  const desktopTree = render($, {
    surface: "desktop",
    component: "Pane",
    requestId: "codex_tasks",
    props: { isFocused: true, bodyColumns: 80, scroll: { bodyRows: 24 } },
  }, () => null);
  assert.equal(desktopTree.props.width, undefined);
  assert.equal(desktopTree.props.paddingX, "sm");

  const terminalTree = render($, {
    surface: "terminal",
    component: "Pane",
    requestId: "codex_tasks",
    props: { isFocused: true, bodyColumns: 80, scroll: { bodyRows: 24 } },
  }, () => null);
  assert.equal(terminalTree.props.width, 80);
  assert.equal(terminalTree.props.paddingLeft, 1);
  assert.equal(invalidations, 0);
});
