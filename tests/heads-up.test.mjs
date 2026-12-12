import test from "node:test";
import assert from "node:assert/strict";

import {
  asksAboutNotes,
  DEFAULT_TAG,
  fitCards,
  HEADS_UP_TAG,
  lineKey,
  parseExplanation,
  parseProposal,
  proseMarkdown,
  RESPOND_OPENER,
  respondDraft,
} from "../plugins/heads-up/hooks/prompt.ts";
import {
  ASKED_MS,
  BUILTIN_PLUGIN_NAME,
  CHECK_EVERY,
  looksToSkipAfter,
  register,
  SESSIONS_MAX,
  SHOWN_KEEP_MS,
  upsertSession,
} from "../plugins/heads-up/hooks/register.ts";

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
  if (node.type === "Code") return node.props.source ?? "";
  return (node.children ?? []).map(textOf).join("");
}

function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

function createHarness({
  sessionId = "sess-1",
  surfaces = ["desktop"],
  plugins = [],
  env = {},
  forkImpl,
  promptReadImpl,
  promptFillImpl,
  promptSubmitImpl,
} = {}) {
  const store = new Map();
  const hooks = new Map();
  const forks = [];
  const toasts = [];
  const fills = [];
  const submits = [];
  const timers = [];
  let currentSurfaces = [...surfaces];
  let invalidations = 0;

  const on = (event, matcherOrHandler, maybeHandler) => {
    const handler = typeof matcherOrHandler === "function" ? matcherOrHandler : maybeHandler;
    hooks.set(event, handler);
  };
  register(on);

  const ui = fakeUi();
  const engine = {
    session: {
      id: async () => sessionId,
      surfaces: async () => [...currentSurfaces],
    },
    env: {
      get: async (name) => env[name],
    },
    state: {
      get: async ({ plugin, key }) => (plugin === "engine" && key === "plugins" ? { value: plugins } : { value: undefined }),
    },
    store: {
      get: async (key) => store.get(key),
      set: async (key, value) => { store.set(key, value); },
    },
    model: {
      fork: async (opts) => {
        forks.push(opts);
        return forkImpl ? forkImpl(opts, forks.length) : { isAnswered: true, text: "learn: none" };
      },
    },
    prompt: {
      read: async () => (promptReadImpl ? promptReadImpl() : { text: "" }),
      fill: async (opts) => {
        fills.push(opts);
        return promptFillImpl ? promptFillImpl(opts) : { isFilled: true };
      },
      submit: async (opts) => {
        submits.push(opts);
        if (promptSubmitImpl) return promptSubmitImpl(opts);
        return { text: opts.text };
      },
    },
    clock: {
      after: (ms, fn) => {
        const record = { ms, fn, cancelled: false };
        timers.push(record);
        return { cancel: () => { record.cancelled = true; } };
      },
    },
    ui: {
      resolve: () => ui,
      invalidate: () => { invalidations += 1; },
      toast: (msg) => { toasts.push(msg); },
    },
  };

  async function runStep(event) {
    const handler = hooks.get("turn.step");
    const gen = handler(engine, event, async function* () { return "next-ok"; });
    while (true) {
      const step = await gen.next();
      if (step.done) break;
    }
    await flush();
    await flush();
  }

  async function render({ surface = "desktop", props = {} } = {}) {
    const handler = hooks.get("ui.render");
    const sentinel = Symbol("next");
    const rendered = await handler(
      engine,
      { surface, component: "AbovePrompt", props },
      async () => sentinel,
    );
    return rendered === sentinel ? null : rendered;
  }

  async function submitPromptResult({ text = "hello", origin = { kind: "composer" }, command, context } = {}) {
    const handler = hooks.get("prompt.submit");
    let passed;
    const result = await handler(engine, { text, origin, command, context }, async (e) => {
      passed = e;
      return {};
    });
    await flush();
    await flush();
    return { result, passed };
  }

  async function submitPrompt(opts = {}) {
    return (await submitPromptResult(opts)).passed;
  }

  async function detach(nextSurfaces) {
    currentSurfaces = [...nextSurfaces];
    await hooks.get("session.detach")(engine, {}, async () => {});
  }

  async function classicSessionEndOther(sid = sessionId) {
    await hooks.get("classic.SessionEnd")(engine, { session_id: sid, reason: "other" }, async () => {});
  }

  async function endSession(reason = "exit", sid = sessionId) {
    await hooks.get("session.end")(engine, { sessionId: sid, reason }, async () => {});
  }

  return {
    store,
    forks,
    toasts,
    fills,
    submits,
    timers,
    setSurfaces: (s) => { currentSurfaces = [...s]; },
    runStep,
    render,
    submitPrompt,
    submitPromptResult,
    detach,
    classicSessionEndOther,
    endSession,
    getInvalidations: () => invalidations,
  };
}

test("parseProposal, parseExplanation, respondDraft, and asksAboutNotes match official rules", () => {
  const proposalCases = [
    { input: "learn: none", expected: { kind: "none" } },
    {
      input: "learn: We gated /ask behind a flag that defaults to off.\ntag: Heads up\nexplain:\n**Multi-turn /ask is off**\n\nTurn it on when ready.",
      expected: {
        kind: "line",
        line: "We gated /ask behind a flag that defaults to off.",
        tag: HEADS_UP_TAG,
        explanation: "**Multi-turn /ask is off**\n\nTurn it on when ready.",
      },
    },
    {
      input: "- learn: \"缓存 TTL 改成 1 小时\" tag: you should know",
      expected: { kind: "line", line: "缓存 TTL 改成 1 小时。", tag: DEFAULT_TAG },
    },
    { input: "learn: " + "x".repeat(250), expected: { kind: "unparsable" } },
    { input: "random text", expected: { kind: "unparsable" } },
  ];
  for (const { input, expected } of proposalCases) {
    assert.deepEqual(parseProposal(input), expected, `input=${JSON.stringify(input)}`);
  }

  assert.equal(lineKey("Cache TTL changed."), lineKey("  cache ttl changed"));
  assert.equal(lineKey("缓存已修改。"), lineKey("缓存已修改"));

  const cards = parseExplanation([
    "**Orders DB CPU**",
    "Line one",
    "- bullet *item* with `code`",
    "```",
    "read -> decrypt -> return",
    "```",
    "After sketch.",
  ].join("\n"));
  assert.equal(cards.length, 1);
  assert.equal(cards[0].title, "Orders DB CPU");
  assert.deepEqual(cards[0].sketch, ["read -> decrypt -> return"]);
  assert.equal(cards[0].caption, "After sketch.");

  const fitted = fitCards(cards, 14);
  assert.ok(fitted[0].sketch[0].endsWith("…"));
  assert.ok(proseMarkdown(cards[0].lead, cards[0].title).includes("**Orders DB CPU**"));

  const draft = respondDraft(
    "Check @alice about [Pasted text #1] and ultrathink",
    cards,
    HEADS_UP_TAG,
  );
  assert.ok(draft.startsWith(`${RESPOND_OPENER}\n\n> Heads up · `));
  assert.ok(draft.includes("＠alice"));
  assert.ok(draft.includes("［Pasted text #1]"));
  assert.ok(draft.includes("ultra-think"));

  assert.equal(asksAboutNotes("How do I disable heads up?"), true);
  assert.equal(asksAboutNotes("输入框上方的提示怎么关闭？"), true);
  assert.equal(asksAboutNotes(`${RESPOND_OPENER}\n\n> Heads up · disable flag\n\nPlease fix this bug`), false);
});

test("turn.step gates by surfaces, seenSurfaces, backoff, dedupe, stale, and debug checks", async () => {
  // Headless / unmounted desktop / builtin active never fork.
  const headless = createHarness({ surfaces: [] });
  await headless.runStep({ index: CHECK_EVERY, turnId: "t1" });
  assert.equal(headless.forks.length, 0);

  const unmounted = createHarness({ surfaces: ["desktop"] });
  await unmounted.runStep({ index: CHECK_EVERY, turnId: "t1" });
  assert.equal(unmounted.forks.length, 0);

  const builtin = createHarness({ plugins: [{ name: BUILTIN_PLUGIN_NAME }] });
  await builtin.render();
  await builtin.runStep({ index: CHECK_EVERY, turnId: "t1" });
  assert.equal(builtin.forks.length, 0);

  // Full cadence, backoff, dedupe, and debug flow.
  let replyIndex = 0;
  const replies = [
    "learn: First note.\ntag: Heads up\nexplain:\n**Title 1**\nBody 1",
    "learn: Second note.\ntag: You should know\nexplain:\n**Title 2**\nBody 2",
    "learn: Third note.\ntag: Heads up\nexplain:\n**Title 3**\nBody 3",
    "learn: Third note.", // deduped against seen
    "learn: Fourth note.\ntag: Heads up\nexplain:\n**Title 4**\nBody 4",
  ];
  const h = createHarness({
    env: { HEADS_UP_DEBUG: "true" },
    forkImpl: async () => ({ isAnswered: true, text: replies[replyIndex++] ?? "learn: none" }),
  });
  await h.render();

  // Detach removes desktop surface so fork is skipped until re-mounted.
  await h.detach([]);
  await h.runStep({ index: CHECK_EVERY, turnId: "t0" });
  assert.equal(h.forks.length, 0);
  h.setSurfaces(["desktop"]);
  await h.render();

  // Trigger 3 consecutive ignored offers -> typedPastInARow=3 -> looksToSkip=1.
  for (let i = 1; i <= 3; i += 1) {
    await h.runStep({ index: CHECK_EVERY, turnId: `t${i}` });
    assert.equal(h.forks.length, i);
    assert.deepEqual(Object.keys(h.forks[i - 1]), ["prompt"]); // no effort passed
    await h.submitPrompt({ text: `msg ${i}a` });
    await h.runStep({ index: 0, turnId: `t${i}a` });
    assert.ok(await h.render()); // survived 1 prompt -> still shown
    await h.submitPrompt({ text: `msg ${i}b` });
    await h.runStep({ index: 0, turnId: `t${i}b` });
    // After 2 prompts, offer cleared (debug row still shown).
    const afterClear = await h.render();
    assert.ok(textOf(afterClear).includes("debug · check"));
    assert.equal(collect(afterClear, (n) => n.type === "Button").length, 0);
  }

  assert.equal(h.store.get("typedPastInARow"), 3);
  assert.equal(h.store.get("looksToSkip"), looksToSkipAfter(3));
  assert.equal(looksToSkipAfter(3), 1);

  // Next eligible step is skipped due to looksToSkip=1.
  await h.runStep({ index: CHECK_EVERY, turnId: "t-skip" });
  assert.equal(h.forks.length, 3);
  assert.equal(h.store.get("looksToSkip"), 0);

  // Next step runs: duplicate line is deduped against seen, then fourth succeeds.
  await h.runStep({ index: CHECK_EVERY, turnId: "t4" });
  assert.equal(h.forks.length, 4);
  await h.runStep({ index: CHECK_EVERY * 2, turnId: "t4" });
  assert.equal(h.forks.length, 5);
  assert.ok(h.forks[4].prompt.includes("Third note.")); // me updated on deduped/shown
  const shownTree = await h.render();
  assert.ok(textOf(shownTree).includes("Fourth note."));

  // Clicking Knew resets typedPastInARow & looksToSkip.
  collect(shownTree, (n) => n.type === "Button" && n.props.label === "已经知道")[0].props.onPress();
  await flush();
  await flush();
  assert.equal(h.store.get("typedPastInARow"), 0);
  assert.equal(h.store.get("looksToSkip"), 0);
});

test("offer instant expand, fallback explain, about toggle, external hiding, and hasSurvey", async () => {
  // 1. Pre-generated explanation expands immediately with zero extra fork.
  const h = createHarness({
    forkImpl: async () => ({
      isAnswered: true,
      text: "learn: Caching adds write cost.\ntag: Heads up\nexplain:\n**One-off cost rises**\n\n```\n1.25x -> 0.1x\n```\nCheck follow-up rate.",
    }),
  });
  await h.render();
  await h.runStep({ index: CHECK_EVERY, turnId: "t1" });
  assert.equal(h.forks.length, 1);

  const offerTree = await h.render();
  const offerButtons = collect(offerTree, (n) => n.type === "Button");
  assert.deepEqual(offerButtons.map((b) => [b.props.hotkey, b.props.label]), [["1", "了解更多"], ["2", "已经知道"], ["3", "这是什么"], ["0", "关闭"]]);
  assert.equal(offerButtons[3].props.role, "dismiss");
  assert.ok(offerButtons.every((b) => b.props.plain === undefined));
  assert.ok(collect(offerTree, (n) => n.type === "Text" && n.props.color === "subtle").length >= 1);
  assert.ok(collect(offerTree, (n) => n.type === "Box" && n.props.width === 60).length === 1); // hover about card

  // Toggle "这是什么" -> swaps body to about copy & button to "返回主题".
  offerButtons[2].props.onPress();
  await flush();
  const aboutTree = await h.render();
  assert.ok(textOf(aboutTree).includes("侧边代理会在 Claude 工作时为你把关"));
  assert.ok(collect(aboutTree, (n) => n.type === "Button" && n.props.label === "返回主题").length === 1);

  // hasSurvey hides offer.
  assert.equal(await h.render({ props: { hasSurvey: true } }), null);

  // Toggle back then click "了解更多" -> expands with zero extra fork.
  collect(aboutTree, (n) => n.type === "Button" && n.props.label === "返回主题")[0].props.onPress();
  await flush();
  const restoredOffer = await h.render();
  collect(restoredOffer, (n) => n.type === "Button" && n.props.label === "了解更多")[0].props.onPress();
  await flush();
  await flush();
  assert.equal(h.forks.length, 1);

  const explainedTree = await h.render();
  assert.ok(textOf(explainedTree).includes("**One\\-off cost rises**"));
  assert.ok(collect(explainedTree, (n) => n.type === "Code").length === 1);
  const expButtons = collect(explainedTree, (n) => n.type === "Button");
  assert.deepEqual(expButtons.map((b) => [b.props.hotkey, b.props.label]), [["1", "明白了"], ["2", "在主对话继续聊"], ["0", "关闭"]]);
  assert.equal(expButtons[2].props.role, "dismiss");

  // hasSurvey keeps explained body but hides all buttons.
  const surveyExplained = await h.render({ props: { hasSurvey: true } });
  assert.ok(textOf(surveyExplained).includes("**One\\-off cost rises**"));
  assert.equal(collect(surveyExplained, (n) => n.type === "Button").length, 0);

  // 2. External user hides about card and button; missing explanation falls back to fork -> explaining -> failed.
  let releaseExplain;
  const ext = createHarness({
    env: { USER_TYPE: "external" },
    forkImpl: (opts, idx) => {
      if (idx === 1) return Promise.resolve({ isAnswered: true, text: "learn: Missing explain body." });
      return new Promise((resolve) => {
        releaseExplain = () => resolve({ isAnswered: false, reason: "api-error", text: "" });
      });
    },
  });
  await ext.render();
  await ext.runStep({ index: CHECK_EVERY, turnId: "t1" });
  const extOffer = await ext.render();
  assert.deepEqual(collect(extOffer, (n) => n.type === "Button").map((b) => b.props.label), ["了解更多", "已经知道", "关闭"]);
  assert.equal(collect(extOffer, (n) => n.type === "Box" && n.props.width === 60).length, 0);

  collect(extOffer, (n) => n.type === "Button" && n.props.label === "了解更多")[0].props.onPress();
  await flush();
  const explainingTree = await ext.render();
  assert.ok(textOf(explainingTree).includes("稍等…"));
  assert.equal(collect(explainingTree, (n) => n.type === "Button").length, 0);

  releaseExplain();
  await flush();
  await flush();
  const failedTree = await ext.render();
  assert.ok(textOf(failedTree).includes("没能生成解释"));
  const failedButtons = collect(failedTree, (n) => n.type === "Button");
  assert.deepEqual(failedButtons.map((b) => [b.props.hotkey, b.props.label]), [["0", "好的"]]);
  assert.equal(failedButtons[0].props.role, "dismiss");
});

test("Chat in main session covers replace, append, command refusal, dialog refusal, and no_composer submit", async () => {
  const cases = [
    {
      name: "empty composer -> replace succeeds",
      surface: "desktop",
      existing: "",
      fillResult: { isFilled: true },
      expectMode: "replace",
      expectCleared: true,
      expectSubmit: false,
      expectToast: null,
    },
    {
      name: "desktop normal draft -> append succeeds",
      surface: "desktop",
      existing: "my draft",
      fillResult: { isFilled: true },
      expectMode: "append",
      expectCleared: true,
      expectSubmit: false,
      expectToast: null,
    },
    {
      name: "desktop slash command draft -> toast busy",
      surface: "desktop",
      existing: "/clear",
      fillResult: { isFilled: true },
      expectMode: null,
      expectCleared: false,
      expectSubmit: false,
      expectToast: "输入框里还有内容",
    },
    {
      name: "empty composer + dialog refusal -> toast dialog",
      surface: "desktop",
      existing: "",
      fillResult: { isFilled: false, refusal: "dialog" },
      expectMode: "replace",
      expectCleared: false,
      expectSubmit: false,
      expectToast: "当前有弹窗未关闭",
    },
    {
      name: "empty composer + no_composer -> fallback submit",
      surface: "desktop",
      existing: "",
      fillResult: { isFilled: false, refusal: "no_composer" },
      expectMode: "replace",
      expectCleared: true,
      expectSubmit: true,
      expectToast: null,
    },
    {
      name: "no_composer + dropped submit -> keep note and toast",
      surface: "desktop",
      existing: "",
      fillResult: { isFilled: false, refusal: "no_composer" },
      submitResult: { drop: "blocked" },
      expectMode: "replace",
      expectCleared: false,
      expectSubmit: true,
      expectToast: "没能把这条提示发到主对话",
    },
  ];

  for (const tc of cases) {
    const h = createHarness({
      promptReadImpl: () => ({ text: tc.existing }),
      promptFillImpl: () => tc.fillResult,
      ...(tc.submitResult ? { promptSubmitImpl: () => tc.submitResult } : {}),
      forkImpl: async () => ({
        isAnswered: true,
        text: "learn: Tradeoff note.\ntag: Heads up\nexplain:\n**Title**\nBody detail.",
      }),
    });
    await h.render({ surface: tc.surface });
    await h.runStep({ index: CHECK_EVERY, turnId: "t1" });
    const offer = await h.render({ surface: tc.surface });
    collect(offer, (n) => n.type === "Button" && n.props.label === "了解更多")[0].props.onPress();
    await flush();
    await flush();
    const explained = await h.render({ surface: tc.surface });
    collect(explained, (n) => n.type === "Button" && n.props.label === "在主对话继续聊")[0].props.onPress();
    await flush();
    await flush();

    assert.equal(h.fills[0]?.mode ?? null, tc.expectMode, tc.name);
    assert.equal((await h.render({ surface: tc.surface })) === null, tc.expectCleared, tc.name);
    assert.equal(h.submits.length > 0, tc.expectSubmit, tc.name);
    if (tc.expectSubmit) {
      assert.ok(h.submits[0].text.startsWith(RESPOND_OPENER), tc.name);
      assert.ok(!h.submits[0].text.endsWith("\n\n"), tc.name);
    }
    if (tc.expectToast) {
      assert.ok(h.toasts[0]?.includes(tc.expectToast), tc.name);
    } else {
      assert.equal(h.toasts.length, 0, tc.name);
    }
  }
});

test("asked feedback flow, 20s timeout, and prompt.submit context injection", async () => {
  const h = createHarness({
    forkImpl: async () => ({
      isAnswered: true,
      text: "learn: Important constraint.\ntag: You should know\nexplain:\n**Constraint**\nDetails.",
    }),
  });
  await h.render();

  // Prompt injection for app mode (Chinese question) and cloud mode.
  const appSubmitted = await h.submitPrompt({ text: "上面的提示是什么，怎么关闭？" });
  assert.equal(appSubmitted.context.length, 1);
  assert.ok(appSubmitted.context[0].includes("heads-up@y-cruce-codex"));
  assert.ok(appSubmitted.context[0].includes("Claude Desktop"));

  const cloud = createHarness({ env: { CLAUDE_CODE_REMOTE: "1" } });
  await cloud.render();
  const cloudSubmitted = await cloud.submitPrompt({ text: "how do I turn off heads up" });
  assert.ok(cloudSubmitted.context[0].includes("cloud session"));

  // Offer -> Dismiss -> asked (4 buttons) -> "有帮助" writes known.
  await h.runStep({ index: CHECK_EVERY, turnId: "t1" });
  const offer = await h.render();
  collect(offer, (n) => n.type === "Button" && n.props.label === "关闭")[0].props.onPress();
  await flush();
  await flush();
  const askedOffer = await h.render();
  assert.ok(textOf(askedOffer).includes("已关闭。"));
  assert.deepEqual(
    collect(askedOffer, (n) => n.type === "Button").map((b) => [b.props.hotkey, b.props.label]),
    [["1", "有帮助"], ["2", "不相关"], ["3", "没看懂"], ["0", "关闭"]],
  );
  assert.equal(h.timers[0].ms, ASKED_MS);
  collect(askedOffer, (n) => n.type === "Button" && n.props.label === "有帮助")[0].props.onPress();
  await flush();
  await flush();
  assert.equal(h.timers[0].cancelled, true);
  assert.deepEqual(h.store.get("known"), ["Important constraint."]);
  assert.equal(await h.render(), null);

  // Explained -> Dismiss -> asked (3 buttons, no 不相关) -> 20s timeout clears without resetting backoff.
  h.store.set("seen", []);
  h.store.set("known", []);
  h.store.set("typedPastInARow", 2);
  await h.runStep({ index: CHECK_EVERY, turnId: "t2" });
  const offer2 = await h.render();
  collect(offer2, (n) => n.type === "Button" && n.props.label === "了解更多")[0].props.onPress();
  await flush();
  await flush();
  const explained2 = await h.render();
  collect(explained2, (n) => n.type === "Button" && n.props.label === "关闭")[0].props.onPress();
  await flush();
  await flush();
  const askedExp = await h.render();
  assert.deepEqual(
    collect(askedExp, (n) => n.type === "Button").map((b) => [b.props.hotkey, b.props.label]),
    [["1", "有帮助"], ["2", "没看懂"], ["0", "关闭"]],
  );
  h.timers.at(-1).fn();
  await flush();
  await flush();
  assert.equal(await h.render(), null);
});

test("72h session eviction protection, classic.SessionEnd(other), and unattended explaining cleanup", async () => {
  const now = 1_700_000_000_000;
  const oldProtected = { id: "keep-me", view: { kind: "offer", line: "Protected.", shownAt: now - 1000 } };
  const oldUnprotected = { id: "evict-me" };
  const filler = Array.from({ length: SESSIONS_MAX - 2 }, (_, idx) => ({
    id: `s-${idx}`,
    view: { kind: "offer", line: `Line ${idx}.`, shownAt: now - SHOWN_KEEP_MS - 1000 },
  }));
  const updated = upsertSession([...filler, oldProtected, oldUnprotected], { id: "newest" }, now);
  assert.equal(updated.length, SESSIONS_MAX);
  assert.ok(updated.some((s) => s.id === "keep-me"));
  assert.equal(updated.some((s) => s.id === "evict-me"), false);

  // Unattended explaining view (e.g. after reload) is cleared on render.
  const h = createHarness();
  h.store.set("sessions", [{ id: "sess-1", view: { kind: "explaining", line: "Old.", iteration: 1 } }]);
  assert.equal(await h.render(), null);

  // session.end(other) without classic.SessionEnd(other) leaves open view alone; with it, clears view.
  h.store.set("sessions", [{ id: "sess-1", view: { kind: "offer", line: "Open.", shownAt: Date.now() } }]);
  await h.endSession("other");
  assert.ok(await h.render());

  await h.classicSessionEndOther();
  await h.endSession("other");
  assert.equal(await h.render(), null);
});

test("single-digit prompt.submit intercepts matching view hotkeys and passes others through", async () => {
  const offerView = {
    kind: "offer",
    line: "Caching adds write cost.",
    explanation: "**One-off cost rises**\n\nCheck follow-up rate.",
    shownAt: Date.now(),
  };
  const explainedView = {
    kind: "explained",
    line: "Caching adds write cost.",
    text: "**One-off cost rises**\n\nCheck follow-up rate.",
    iteration: 1,
    shownAt: Date.now(),
  };

  const cases = [
    {
      name: "offer + 1 -> drops and expands",
      view: offerView,
      text: " １ ",
      expectDrop: "heads-up：已按「了解更多」。只发送一个数字会按下提示上的对应按钮，不会发给 Claude。",
      expectKind: "explained",
      expectFilled: false,
    },
    {
      name: "explained + 2 -> drops and chats in main session",
      view: explainedView,
      text: "2",
      expectDrop: "heads-up：已按「在主对话继续聊」。只发送一个数字会按下提示上的对应按钮，不会发给 Claude。",
      expectKind: null,
      expectFilled: true,
    },
    {
      name: "explained + 3 -> no matching hotkey, passes through",
      view: explainedView,
      text: "3",
      expectDrop: null,
      expectKind: "explained",
      expectFilled: false,
    },
    {
      name: "no note + 1 -> passes through",
      view: null,
      text: "1",
      expectDrop: null,
      expectKind: null,
      expectFilled: false,
    },
    {
      name: "offer + numbered prose -> passes through",
      view: offerView,
      text: "1. 先做这个",
      expectDrop: null,
      expectKind: "offer",
      expectFilled: false,
    },
  ];

  for (const tc of cases) {
    const h = createHarness();
    if (tc.view) {
      h.store.set("sessions", [{ id: "sess-1", tag: HEADS_UP_TAG, view: tc.view }]);
    }
    const { result, passed } = await h.submitPromptResult({ text: tc.text });

    if (tc.expectDrop !== null) {
      assert.equal(result?.drop, tc.expectDrop, tc.name);
      assert.equal(passed, undefined, tc.name);
    } else {
      assert.equal(result?.drop, undefined, tc.name);
      assert.equal(passed?.text, tc.text, tc.name);
    }
    const currentView = h.store.get("sessions")?.[0]?.view ?? null;
    assert.equal(currentView?.kind ?? null, tc.expectKind, tc.name);
    assert.equal(h.fills.length > 0, tc.expectFilled, tc.name);
  }
});
