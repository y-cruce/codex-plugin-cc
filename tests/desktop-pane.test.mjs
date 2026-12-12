import test from "node:test";
import assert from "node:assert/strict";

import { DESKTOP_TOP_KEY, desktopPaneBody, formatAnswer, formatQuestion } from "../plugins/codex/hooks/task-pane/desktop-pane.ts";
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
    lastMessage: { kind: "assistant", text: "Updated `register.ts`.", at: "2026-12-10T01:01:00Z" },
    thinkingSince: null,
    compactingSince: null,
    files: [{ path: "/tmp/scratch/greet.mjs", kind: "add", additions: null, deletions: null }],
    usage: { inputTokens: 1200, outputTokens: 340, cachedInputTokens: 0, complete: false, contextUsed: 48000, contextSize: 200000 },
    pendingQuestion: null,
    plan: {
      entries: [
        { content: "Reproduce duplicate push", status: "completed" },
        { content: "Fix dedupe and add test", status: "in_progress" },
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
      { seq: "5", at: "2026-12-10T01:00:40Z", type: "control.message.updated", text: "director → steer: Run `node greet.mjs 小明` too" },
      { seq: "6", at: "2026-12-10T01:01:00Z", type: "message.delta", text: "assistant: Updated `register.ts`.", from: "0" },
    ],
    ...overrides,
  };
}

test("formatQuestion and formatAnswer clean protocol metadata, _other duplicates, and notes", () => {
  const rawQ = "Question request=question:abc ids=q1,q1_other: [q1] Should greet.mjs use Chinese or English? Options: (Recommended) Chinese — default; English — fallback. | [q1_other] Optional free-form answer to: Should greet.mjs use Chinese or English?";
  const formattedQ = formatQuestion(rawQ);
  assert.doesNotMatch(formattedQ, /request=|ids=|\[q1\]|q1_other|Optional free-form/);
  assert.match(formattedQ, /^Should greet\.mjs use Chinese or English\?/);
  assert.match(formattedQ, /- \(Recommended\) Chinese — default\n- English — fallback/);

  const rawA = "q1: 中文\nq1_other: 中文。 user_note: 按原计划写，内容自定，一行就够。";
  assert.equal(formatAnswer(rawA), "中文\n\n按原计划写，内容自定，一行就够。");

  const multiA = "q1: A\nq1_other: A, keep old path\nq2: B\nuser_note: check tests";
  assert.equal(formatAnswer(multiA), "- A\n- B\n\nkeep old path\n\ncheck tests");
});

test("desktopPaneBody aligns all plain buttons, pins bottom, renders bordered cards, status at trace end, and textarea composer", () => {
  const ui = fakeUi();
  const now = Date.parse("2026-12-10T01:01:30Z");

  // Empty state: single line, honors minHeight rows.
  const empty = desktopPaneBody(ui, { threads: [], now, rows: 24, selected: null, onSelect: () => {} });
  assert.equal(textOf(empty), "No tasks dispatched from this session yet.");
  assert.equal(empty.props.minHeight, 24);

  const expanded = new Set();
  const fold = { isOpen: (k) => expanded.has(k), toggle: (k) => { expanded.has(k) ? expanded.delete(k) : expanded.add(k); } };
  const running = sampleView({ queuedCount: 1 });
  const waitingTask = sampleView({ recordId: "rec-2", jobId: "job-2", label: "Need approval", status: "waiting-for-answer", executor: { kind: "codex", label: "Codex" } });
  const failedTask = sampleView({ recordId: "rec-3", jobId: "job-3", label: "Worktree check", status: "failed", activeRoundId: null, endedAt: "2026-12-10T01:00:50Z" });
  const composer = { Input: ui.Input, key: "codex_input_rec-1_0", value: "", onInput: () => {}, onSubmit: () => {} };

  const tree = desktopPaneBody(ui, {
    threads: [running, waitingTask, failedTask],
    now,
    rows: 28,
    selected: "rec-1",
    onSelect: () => {},
    fold,
    composer,
  });

  // Layout spacing and bottom pinning.
  assert.equal(tree.props.minHeight, 28);
  assert.equal(tree.props.paddingTop, "sm");
  assert.equal(tree.props.paddingBottom, 2);
  assert.equal(tree.props.gap, "lg");
  const [traceBox, footerBox] = tree.children;
  assert.equal(traceBox.props.flexGrow, 1);
  assert.equal(traceBox.props.gap, "md");
  assert.equal(footerBox.props.flexShrink, 0);
  assert.equal(footerBox.props.gap, "md");
  assert.equal(footerBox.children[0].props.gap, undefined);

  // Top data.files summary is removed; no streaming ellipsis line.
  const allText = textOf(tree);
  assert.equal(allText.includes("/tmp/scratch/greet.mjs"), false);
  assert.equal(traceBox.children.some((n) => n.type === "Text" && textOf(n) === "…"), false);
  assert.doesNotMatch(allText, /────|❯|◆|◇|✻/);

  // Every visible plain Button wraps a Box so Desktop draws it with 0px horizontal padding.
  const plainBtns = collect(tree, (n) => n.type === "Button" && n.props.plain && n.props.key !== DESKTOP_TOP_KEY);
  assert.ok(plainBtns.length >= 5);
  for (const btn of plainBtns) {
    assert.equal(btn.children[0]?.type, "Box", `plain button ${btn.props.key} must wrap a Box for alignment`);
  }
  const topAnchorBox = traceBox.children[0];
  assert.equal(topAnchorBox.props.position, "absolute");
  assert.equal(topAnchorBox.props.height, 0);
  assert.equal(topAnchorBox.props.overflow, "hidden");
  assert.equal(topAnchorBox.children[0]?.props.key, DESKTOP_TOP_KEY);

  // Message cards have round border, #8080801a fill, separate caption source, and Markdown body.
  const cards = collect(traceBox, (n) => n.type === "Box" && n.props.borderStyle === "round");
  assert.ok(cards.length >= 3);
  for (const c of cards) {
    assert.equal(c.props.backgroundColor, "#8080801a");
    assert.equal(c.children[0].type, "Text");
    assert.equal(c.children[0].props.size, "caption");
    assert.equal(c.children[1].type, "Markdown");
  }

  // Brief > 6 lines collapses with aligned Show more button.
  const showMore = collect(tree, (n) => n.type === "Button" && n.props.label === "Show more")[0];
  assert.ok(showMore);
  assert.equal(allText.includes("Line 8"), false);
  showMore.props.onPress();
  const afterExpand = desktopPaneBody(ui, { threads: [running, waitingTask, failedTask], now, rows: 28, selected: "rec-1", onSelect: () => {}, fold, composer });
  assert.equal(textOf(afterExpand).includes("Line 8"), true);

  // Composer clips a rows: 2 textarea without submitLabel inside a round Box, beside an independent ↑ Button.
  const inputs = collect(footerBox, (n) => n.type === "Input");
  assert.equal(inputs.length, 1);
  assert.equal(inputs[0].props.rows, 2);
  assert.equal(inputs[0].props.submitLabel, undefined);
  assert.equal(inputs[0].props.placeholder, "Steer this task…");
  const clipBox = collect(footerBox, (n) => n.type === "Box" && n.props.overflow === "hidden" && n.props.borderStyle === "round")[0];
  assert.ok(clipBox);
  assert.equal(clipBox.props.borderColor, "#00000000");
  assert.equal(clipBox.props.padding, 0);
  assert.equal(clipBox.children[0].type, "Input");
  const sendBtn = collect(footerBox, (n) => n.type === "Button" && n.props.key === "codex_btn_submit")[0];
  assert.ok(sendBtn);
  assert.equal(sendBtn.props.label, "↑");

  // Status row sits at the end of traceBox with action priority: compacting > waiting-for-answer > activitySummary > thinking > Working.
  assert.match(textOf(traceBox.children.at(-1)), /Running regression tests.*48k\/200k/);
  const statusCases = [
    [{ compactingSince: "2026-12-10T01:01:00Z", thinkingSince: "2026-12-10T01:01:10Z", activitySummary: "Summarizing" }, /Compacting context/],
    [{ status: "waiting-for-answer", thinkingSince: "2026-12-10T01:01:10Z", activitySummary: "Summarizing" }, /Waiting for answer/],
    [{ thinkingSince: "2026-12-10T01:01:10Z", activitySummary: "正在汇总三路调查结果并核对证据" }, /正在汇总三路调查结果并核对证据/],
    [{ thinkingSince: "2026-12-10T01:01:10Z", activitySummary: undefined }, /Thinking/],
    [{ thinkingSince: null, activitySummary: undefined }, /Working/],
  ];
  for (const [patch, expected] of statusCases) {
    const statusTree = desktopPaneBody(ui, { threads: [sampleView(patch)], now, selected: "rec-1", onSelect: () => {} });
    assert.match(textOf(statusTree.children[0].children.at(-1)), expected);
  }

  // Task list puts dot + name + status inside the Button; only waiting/failed status words carry color.
  const taskBtns = collect(footerBox, (n) => n.type === "Button" && n.props.key?.startsWith("codex_tab_"));
  assert.equal(taskBtns.length, 3);
  assert.ok(textOf(taskBtns[0]).startsWith("● "));
  assert.ok(collect(taskBtns[1], (n) => n.type === "Text" && n.props.color === "warning" && textOf(n) === "waiting")[0]);
  assert.ok(collect(taskBtns[2], (n) => n.type === "Text" && n.props.color === "error" && textOf(n) === "failed")[0]);

  // Pending question renders as a clean card right before the status row (deduped from tail question.opened).
  const waitingView = sampleView({
    status: "waiting-for-answer",
    plan: null,
    pendingQuestion: {
      requestId: "req-1",
      text: "Fallback text",
      openedAt: "2026-12-10T01:01:20Z",
      expiresAt: "2026-12-10T01:06:20Z",
    },
    tail: [
      { seq: "2", at: "2026-12-10T01:01:20Z", type: "question.opened", text: "Question request=req-1 ids=q1,q1_other: [q1] Proceed? Options: Yes; No. | [q1_other] Optional free-form answer to: Proceed?" },
    ],
  });
  const waitingTree = desktopPaneBody(ui, { threads: [waitingView], now, selected: "rec-1", onSelect: () => {} });
  const wChildren = waitingTree.children[0].children;
  const qCard = wChildren.at(-2);
  assert.equal(qCard.props.borderStyle, "round");
  assert.equal(qCard.children[0].props.color, "warning");
  assert.equal(textOf(qCard.children[0]), "Waiting for answer");
  assert.equal(qCard.children[1].type, "Markdown");
  assert.doesNotMatch(textOf(qCard), /request=|q1_other/);
  assert.equal((textOf(waitingTree.children[0]).match(/Proceed\?/g) ?? []).length, 1);
  assert.match(textOf(wChildren.at(-1)), /Waiting for answer/);

  // Completed state hides status row and switches placeholder to new round; unpadded completed tree omits the top anchor.
  const done = sampleView({ status: "completed", activeRoundId: null, endedAt: "2026-12-10T01:01:20Z", activitySummary: "Should not appear" });
  const doneTree = desktopPaneBody(ui, { threads: [done], now, selected: "rec-1", onSelect: () => {}, composer });
  assert.equal(textOf(doneTree).includes("Should not appear"), false);
  assert.equal(collect(doneTree, (n) => n.props.key === DESKTOP_TOP_KEY).length, 0);
  const doneInput = collect(doneTree, (n) => n.type === "Input")[0];
  assert.equal(doneInput.props.rows, 2);
  assert.equal(doneInput.props.placeholder, "Start a new round in this thread…");

  // Bucketed minRows wraps the 1-screen inner viewport at the bottom so trace stays top-aligned inside the viewport; frozen holds trace/plan while status & composer stay live.
  const bucketed = desktopPaneBody(ui, { threads: [done], now, rows: 28, minRows: 64, frozen: running, selected: "rec-1", onSelect: () => {}, composer });
  assert.equal(collect(bucketed, (n) => n.props.key === DESKTOP_TOP_KEY).length, 1);
  assert.equal(bucketed.props.minHeight, 64);
  assert.equal(bucketed.props.justifyContent, "flex-end");
  const innerViewport = bucketed.children[0];
  assert.equal(innerViewport.props.minHeight, 28);
  assert.equal(innerViewport.children[0].props.justifyContent, undefined);
  assert.equal(innerViewport.children[0].props.minWidth, undefined);
  assert.match(textOf(innerViewport.children[0]), /Running regression tests|Plan/);
  assert.match(textOf(innerViewport.children[0].children.at(-1)), /Completed/);
  assert.equal(collect(bucketed, (n) => n.type === "Input")[0].props.placeholder, "Start a new round in this thread…");
  assert.equal(tree.children[0].props.justifyContent, undefined);
});

test("registerTaskPane routes e.surface === 'desktop' to desktopPaneBody with rows=2 and visible bodyRows", () => {
  const hooks = new Map();
  registerTaskPane((event, matcher, cb) => {
    const key = typeof matcher === "function" ? event : `${event}:${matcher?.component ?? ""}`;
    hooks.set(key, typeof matcher === "function" ? matcher : cb);
  }, new Set(), undefined, false);

  const ui = fakeUi();
  let invalidations = 0;
  const $ = {
    clock: { after: () => {} },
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
    props: { isFocused: true, bodyColumns: 80, scroll: { bodyRows: 26 } },
  }, () => null);
  assert.equal(desktopTree.props.width, undefined);
  assert.equal(desktopTree.props.minHeight, 26);

  const terminalTree = render($, {
    surface: "terminal",
    component: "Pane",
    requestId: "codex_tasks",
    props: { isFocused: true, bodyColumns: 80, scroll: { bodyRows: 26 } },
  }, () => null);
  assert.equal(terminalTree.props.width, 80);
  assert.equal(terminalTree.props.paddingLeft, 1);
  assert.equal(invalidations, 0);
});

test("desktop messages keep a table whose cell holds a pipe in a code span", () => {
  const text = "| Max `|y|` | `a\\|b` |\n|---|---|\n| 1 | 2 |\n\n```\n| `x|y` |\n```";
  const tree = desktopPaneBody(fakeUi(), {
    threads: [sampleView({ lastMessage: { kind: "assistant", text, at: "2026-12-10T01:01:00Z" }, tail: [{ seq: "6", at: "2026-12-10T01:01:00Z", type: "message.delta", text: `assistant: ${text}`, from: "0" }] })],
    now: Date.parse("2026-12-10T01:01:30Z"), rows: 24, selected: null, onSelect: () => {},
  });
  assert.ok(collect(tree, (n) => n.type === "Markdown").some((n) => n.props.text === text.replace("`|y|`", "`\\|y\\|`")));
});

test("desktop task list shows model and effort when present and omits them when absent", () => {
  const ui = fakeUi();
  const threads = [
    sampleView({ recordId: "rec-fh", jobId: "job-fh", label: "收尾残留记录", executor: { kind: "acp", label: "Freehand" }, model: "codex/gpt-6.3-astra", effort: null, status: "running" }),
    sampleView({ recordId: "rec-cx", jobId: "job-cx", label: "Check diff", executor: { kind: "codex", label: "Codex" }, model: "gpt-6-astra", effort: "high", status: "completed", activeRoundId: null }),
    sampleView({ recordId: "rec-pi", jobId: "job-pi", label: "Unknown model", executor: { kind: "acp", label: "Pi" }, model: null, effort: null, status: "failed", activeRoundId: null }),
  ];
  const tree = desktopPaneBody(ui, { threads, now: Date.parse("2026-12-10T01:01:30Z"), rows: 24, selected: "rec-fh", onSelect: () => {} });
  const taskBtns = collect(tree, (n) => n.type === "Button" && n.props.key?.startsWith("codex_tab_"));
  assert.equal(taskBtns.length, 3);
  assert.equal(textOf(taskBtns[0]), "● 收尾残留记录 · Freehand · codex/gpt-6.3-astra · running");
  assert.equal(taskBtns[0].props.label, "收尾残留记录 · Freehand · codex/gpt-6.3-astra · running");
  assert.equal(textOf(taskBtns[1]), "● Check diff · Codex · gpt-6-astra high · completed");
  assert.equal(taskBtns[1].props.label, "Check diff · Codex · gpt-6-astra high · completed");
  assert.equal(textOf(taskBtns[2]), "● Unknown model · Pi · failed");
  assert.equal(taskBtns[2].props.label, "Unknown model · Pi · failed");
});
