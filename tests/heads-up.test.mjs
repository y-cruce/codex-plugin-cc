import test from "node:test";
import assert from "node:assert/strict";

import { normalizeKey, parseProposal } from "../plugins/heads-up/hooks/prompt.ts";
import { BUILTIN_PLUGIN_NAME, CHECK_EVERY, register } from "../plugins/heads-up/hooks/register.ts";
import { PREFIX } from "../plugins/heads-up/hooks/view.ts";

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

function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

function createHarness({ sessionId = "sess-1", surfaces = ["desktop"], plugins = [], forkImpl } = {}) {
  const store = new Map();
  const hooks = new Map();
  const forks = [];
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
      surfaces: async () => surfaces,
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
    ui: {
      resolve: () => ui,
      invalidate: () => { invalidations += 1; },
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
  }

  async function render(props = {}) {
    const handler = hooks.get("ui.render");
    const sentinel = Symbol("next");
    const rendered = await handler(
      engine,
      { surface: "desktop", component: "AbovePrompt", props },
      async () => sentinel,
    );
    return rendered === sentinel ? null : rendered;
  }

  async function endSession(reason = "exit") {
    const handler = hooks.get("session.end");
    await handler(engine, { sessionId, reason }, async () => {});
  }

  return { store, forks, runStep, render, endSession, getInvalidations: () => invalidations };
}

test("parseProposal and normalizeKey handle valid, none, and malformed outputs", () => {
  const cases = [
    { input: "learn: none", expected: { kind: "none" } },
    { input: "learn: None.", expected: { kind: "none" } },
    { input: "learn: We gated the new endpoint behind a flag that defaults to off", expected: { kind: "line", line: "We gated the new endpoint behind a flag that defaults to off." } },
    { input: "- learn: \"主代理把缓存 TTL 改成了 1 小时，可能影响实时对账\"", expected: { kind: "line", line: "主代理把缓存 TTL 改成了 1 小时，可能影响实时对账。" } },
    { input: "learn: First clause\nsecond clause\ntag: Heads up", expected: { kind: "line", line: "First clause second clause." } },
    { input: "learn: " + "a".repeat(250), expected: { kind: "unparsable" } },
    { input: "no label here", expected: { kind: "unparsable" } },
  ];
  for (const { input, expected } of cases) {
    assert.deepEqual(parseProposal(input), expected, `input=${JSON.stringify(input)}`);
  }

  assert.equal(normalizeKey("Cache TTL changed."), normalizeKey("  cache ttl changed"));
  assert.equal(normalizeKey("缓存已修改。"), normalizeKey("缓存已修改"));
});

test("turn.step gates by surfaces, cadence, main thread, concurrency, turnId, dedupe, and builtin plugin", async () => {
  // Headless session (no attached surfaces) -> never forks.
  const headless = createHarness({
    surfaces: [],
    forkImpl: async () => ({ isAnswered: true, text: "learn: Should not appear." }),
  });
  await headless.runStep({ index: CHECK_EVERY, turnId: "t1" });
  assert.equal(headless.forks.length, 0);

  // Builtin already registered -> never forks, never renders.
  const builtin = createHarness({
    plugins: [{ name: BUILTIN_PLUGIN_NAME }],
    forkImpl: async () => ({ isAnswered: true, text: "learn: Should not appear." }),
  });
  await builtin.runStep({ index: CHECK_EVERY, turnId: "t1" });
  assert.equal(builtin.forks.length, 0);
  assert.equal(await builtin.render(), null);

  // Main harness with controlled deferred fork to test concurrency & gating.
  let releaseFork;
  const h = createHarness({
    forkImpl: (opts, callIndex) => {
      if (callIndex === 1) {
        return new Promise((resolve) => {
          releaseFork = () => resolve({ isAnswered: true, text: "learn: 默认关闭了特性开关，用户暂时看不到新功能。" });
        });
      }
      return Promise.resolve({ isAnswered: true, text: "learn: 默认关闭了特性开关，用户暂时看不到新功能" });
    },
  });

  // Non-multiple and subagent steps are ignored.
  await h.runStep({ index: 0, turnId: "t1" });
  await h.runStep({ index: CHECK_EVERY - 1, turnId: "t1" });
  await h.runStep({ index: CHECK_EVERY, turnId: "t1", agentId: "sub-1" });
  assert.equal(h.forks.length, 0);

  // Step 6 starts one fork; step 12 while in-flight is skipped.
  await h.runStep({ index: CHECK_EVERY, turnId: "t1" });
  await h.runStep({ index: CHECK_EVERY * 2, turnId: "t2" });
  assert.equal(h.forks.length, 1);
  assert.equal(h.forks[0].effort, "low");

  releaseFork();
  await flush();

  // Visible note suppresses further forks.
  await h.runStep({ index: CHECK_EVERY * 3, turnId: "t3" });
  assert.equal(h.forks.length, 1);

  const tree = await h.render();
  assert.ok(tree);
  assert.ok(textOf(tree).includes(`${PREFIX}默认关闭了特性开关，用户暂时看不到新功能。`));

  // Dismiss then try same turnId (suppressed) and next turnId with duplicate line (deduped against seen).
  const dismissBtn = collect(tree, (n) => n.type === "Button" && n.props.label === "关闭")[0];
  dismissBtn.props.onPress();
  await flush();
  assert.equal(await h.render(), null);

  await h.runStep({ index: CHECK_EVERY * 4, turnId: "t1" });
  assert.equal(h.forks.length, 1);

  await h.runStep({ index: CHECK_EVERY * 4, turnId: "t4" });
  assert.equal(h.forks.length, 2);
  assert.equal(await h.render(), null);
  assert.equal(h.store.get("seen").length, 1);
  assert.equal(h.store.get("known"), undefined);
});

test("button transitions: learn more (loading, explained, failed), known, and session.end", async () => {
  let resolveExplain;
  let explainMode = "ok";
  const h = createHarness({
    forkImpl: (opts) => {
      if (opts.prompt.includes('clicked "Learn more"')) {
        if (explainMode === "fail") return Promise.resolve({ isAnswered: false, text: "" });
        return new Promise((resolve) => {
          resolveExplain = () => resolve({ isAnswered: true, text: "**开关默认关闭**\n\n需要手动打开才能生效。" });
        });
      }
      return Promise.resolve({ isAnswered: true, text: "learn: Feature flag is off by default." });
    },
  });

  await h.runStep({ index: CHECK_EVERY, turnId: "t1" });
  assert.equal(await h.render({ hasSurvey: true }), null);

  const offerTree = await h.render();
  const labels = collect(offerTree, (n) => n.type === "Button").map((b) => b.props.label);
  assert.deepEqual(labels, ["了解更多", "已经知道", "关闭"]);

  // Click "了解更多" twice while loading -> only one explain fork, renders loading state.
  const learnBtn = collect(offerTree, (n) => n.type === "Button" && n.props.label === "了解更多")[0];
  learnBtn.props.onPress();
  learnBtn.props.onPress();
  await flush();
  assert.equal(h.forks.length, 2);
  const loadingTree = await h.render();
  assert.ok(textOf(loadingTree).includes("正在生成解释…"));

  resolveExplain();
  await flush();

  const explainedTree = await h.render();
  assert.ok(textOf(explainedTree).includes("**开关默认关闭**"));
  const explainedLabels = collect(explainedTree, (n) => n.type === "Button").map((b) => b.props.label);
  assert.deepEqual(explainedLabels, ["已经知道", "关闭"]);

  // Click "已经知道" records known and clears view.
  const knownBtn = collect(explainedTree, (n) => n.type === "Button" && n.props.label === "已经知道")[0];
  knownBtn.props.onPress();
  await flush();
  assert.equal(await h.render(), null);
  assert.deepEqual(h.store.get("known"), ["Feature flag is off by default."]);

  // Trigger a new note and verify explain failure + session.end cleanup.
  explainMode = "fail";
  h.store.set("seen", []);
  h.store.set("known", []);
  await h.runStep({ index: CHECK_EVERY, turnId: "t2" });
  const offer2 = await h.render();
  collect(offer2, (n) => n.type === "Button" && n.props.label === "了解更多")[0].props.onPress();
  await flush();
  const failedTree = await h.render();
  assert.ok(textOf(failedTree).includes("生成解释失败"));

  await h.endSession("exit");
  assert.equal(await h.render(), null);
});
