import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DirectorChannel } from "../plugins/codex/scripts/director-channel.mjs";
import { runIngress } from "../plugins/codex/scripts/director-ingress.mjs";
import { DirectorPublisher, directorEvent, deliveryRoot, wasDelivered, eventPaths } from "../plugins/codex/scripts/lib/director-delivery.mjs";
import { admitDirector, directorChannel, directorIngress } from "../plugins/codex/hooks/director-channel/register.ts";
import { streamJobEvents } from "../plugins/codex/scripts/lib/job-events.mjs";
import { goalCommand, goalFromMessages, pushLine, registerTaskPane, shouldDropMonitorEnd, shouldDropMonitorExpiry, supportsMidTurnSubmit } from "../plugins/codex/hooks/task-pane/register.ts";
import { paneBody } from "../plugins/codex/hooks/task-pane/pane.ts";
import { isOver } from "../plugins/codex/hooks/live-tool-row/view.ts";
import { askPane, renderPaneReply } from "../plugins/codex/scripts/lib/pane-channel.mjs";
import { buildSingleJobSnapshot, readStoredJob } from "../plugins/codex/scripts/lib/job-control.mjs";
import { observationThreads } from "../plugins/codex/scripts/lib/observation-paths.mjs";
import { resolveStateDir, upsertJob, writeJobFile } from "../plugins/codex/scripts/lib/state.mjs";
import { isolateTestEnvironment, makeTempDir, waitFor, within } from "./helpers.mjs";

const isHold = request => request.tool === "Monitor" && request.command?.startsWith(": Codex jobs running");

// The pane runs the director ingress ahead of its own prompt.submit; this is that chain.
const through = (director) => async ($, e, next) => {
  const admitted = await admitDirector($, director, e);
  if ("drop" in admitted) return admitted;
  const result = await next(admitted.event);
  if (!result?.drop && admitted.accept) await directorIngress($, "accept", admitted.accept);
  return result;
};

// The hooks run the delivery record's script through $.process.run; here it runs in-process.
const ingressRun = async (args, init) => String(args[1] ?? "").endsWith("/director-ingress.mjs")
  ? { exitCode: 0, stdout: JSON.stringify(await runIngress(args[2], JSON.parse(init.stdin))), stderr: "" } : null;

const view = {
  pendingQuestion: { requestId: "0", text: "是否允许修改测试文件？", openedAt: "", expiresAt: null },
  lastMessage: { kind: "assistant", text: "四条都修好了", at: "" },
};

const clockSleep = (_ms, { signal }) => new Promise((_, reject) => {
  signal.addEventListener("abort", () => reject(signal.reason), { once: true });
});

async function paneHarness(stored = new Map(), openResult = { isPlaced: false, reason: "narrow terminal" }, sessionId = "session", options = {}) {
  const hooks = new Map();
  const timers = new Map();
  const opened = [];
  const files = new Map();
  const dirs = new Set(["/work", ...(options.dirs ?? [])]);
  const logs = [];
  const debugLogs = [];
  const toasts = [];
  const notices = [];
  const invalidations = [];
  const focusCalls = [];
  const scrollCalls = [];
  let inRender = false;
  let now = options.now ?? Date.now();
  let startedAt = options.startedAt ?? now;
  const workspaceRoot = options.workspaceRoot ?? "/work";
  dirs.add(workspaceRoot);
  const statPaths = [];
  const refusedReads = [];
  const observed = [];
  const acks = [];
  const dataName = options.dataName ?? "codex";
  const base = options.fallback ? "/tmp/codex-companion/main" : `/home/test/.claude/plugins/data/${dataName}/state/main`;
  const jobPath = `${base}/jobs/job-a.json`;
  const viewPath = `${base}/thread-records/record-a/live-view.json`;
  const live = {
    schemaVersion: 1, recordId: "record-a", jobId: "job-a", label: "Alpha task",
    status: "running", startedAt: new Date(now).toISOString(), endedAt: null,
    activeRoundId: "job-a", latestRoundId: "job-a", rounds: [], tail: [],
    activeCommands: [], files: [], pendingQuestion: null, lastMessage: null,
    usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, complete: false },
    history: { continuity: "complete", committedSeq: "0" },
  };
  files.set(jobPath, { id: "job-a", sessionId, workspaceRoot, status: "running" });
  files.set(viewPath, live);
  for (const [file, value] of options.preset ?? []) files.set(file, value);
  const listing = [{ id: "record-a", recordId: "record-a", jobId: "job-a", label: live.label,
    status: "running", live: true, sessionIds: [sessionId], viewPath, historyAvailable: false, directorPush: true }];
  let threads = listing;
  let writes = 0;
  let failWrites = options.failWrites ?? 0;
  let viewRead;
  let viewReadPath = viewPath;
  let threadRead = options.threadRead;
  let mtime = options.mtime ?? now;
  const read = async (path) => {
    if (!files.has(path)) throw Object.assign(new Error(`ENOENT: ${path}`), options.plainFsErrors ? {} : { code: "ENOENT" });
    return JSON.stringify(files.get(path));
  };
  const element = (type) => (props) => ({ type, ...props });
  const pluginRoot = options.pluginRoot ?? "/plugin";
  const engine = {
    plugin: { name: "codex", root: pluginRoot },
    session: { surfaces: async () => options.surfaces ?? ["terminal"], cwd: async () => "/work", id: async () => { if (options.sessionRead) await options.sessionRead(); return sessionId; }, usage: async () => ({ startedAt }),
      ...(options.version ? { version: async () => ({ version: options.version }) } : {}),
      messages: async () => options.messages ?? [], ...(options.send && { send: options.send }) },
    env: { get: async (name) => name === "CLAUDE_CODE_ENTRYPOINT" ? options.entrypoint
      : name === "TMPDIR" ? options.tmpdir ?? "/tmp" : "/home/test" },
    clock: { now: async () => { if (options.clockNow) await options.clockNow(); return now; }, sleep: clockSleep, every: (ms, fn) => { timers.set(ms, fn); return { cancel: () => timers.delete(ms) }; }, after: (_ms, fn) => setImmediate(() => { if (!options.unloaded?.()) fn(); }) },
    store: { get: async (key) => { if (options.storeRead) await options.storeRead(key); return stored.get(key); }, set: async (key, value) => {
      if (options.storeWrite) await options.storeWrite(key, value);
      if (key === `codex:tasks:${sessionId}` && failWrites-- > 0) throw new Error("Lock file is already being held");
      stored.set(key, value);
      if (key === `codex:tasks:${sessionId}`) writes++;
    } },
    fs: {
      exists: async (path) => files.has(path) || dirs.has(path) || path === `${pluginRoot}/scripts/codex-companion.mjs` || path === "/home/test/.claude/skills/code-director/scripts/dispatch.sh",
      list: async (path) => options.fsList ? options.fsList(path, files) : path.endsWith("plugins/data") ? options.fallback ? [] : [{ kind: "dir", name: dataName }]
        : path.endsWith("/state") || options.fallback && path === "/tmp/codex-companion" ? [{ kind: "dir", name: "main" }]
        : path.endsWith("/jobs") && files.has(jobPath) ? [{ name: "job-a.json", kind: "file", mtimeMs: mtime, isLink: false, ...options.jobEntry }] : [],
      stat: async (path) => {
        statPaths.push(path);
        if (dirs.has(path)) return { kind: "dir", mtimeMs: mtime };
        await read(path);
        return { mtimeMs: mtime };
      },
      write: async (path, text) => { if (options.fileWrite) await options.fileWrite(path, text); files.set(path, path.endsWith(".json") ? JSON.parse(text) : text); },
      read: async (path) => {
        const text = await read(path);
        // The hooks host rejects reads over 4 MiB; stat still succeeds.
        if (Buffer.byteLength(text) > 4 * 1024 * 1024) {
          refusedReads.push(path);
          throw new Error("File exceeds 4 MiB read limit");
        }
        if (path === viewReadPath && viewRead) {
          const wait = viewRead;
          viewRead = null;
          await wait();
        }
        return text;
      },
    },
    process: { run: async (args, init) => {
      if (options.ingressRun && String(args[1] ?? "").endsWith("/director-ingress.mjs")) return options.ingressRun(args, init);
      const routed = await ingressRun(args, init);
      if (routed) return routed;
      if (args[1] === `${pluginRoot}/scripts/activity-summary.mjs`) return options.activityRun(init);
      if (args[3] === "codex-monitor-stop") return options.stopProcess ? options.stopProcess(args) : { exitCode: 0, stdout: "", stderr: "" };
      if (args[0] === "rm") { files.delete(args[2]); return { exitCode: 0, stdout: "", stderr: "" }; }
      if (args[2] === "message" && options.messageRun) return options.messageRun(args, init);
      if (args[0] === "sh" && args[2] === "echo $PPID" && options.ppidProbe) return options.ppidProbe();
      if (args[0] === "sh" && options.ppid) return { exitCode: 0, stdout: `${options.ppid}\n`, stderr: "" };
      // Node names the command, not the directory, when a spawn's cwd is gone.
      if (!dirs.has(init.cwd)) throw new Error(`spawn ${args[0]} ENOENT`);
      if (args[0] === "bash") return { exitCode: 0, stdout: "/companion.mjs", stderr: "" };
      if (args[0] === "pgrep" && options.pgrep) return options.pgrep(args)
      if (args[0] === "pgrep") return { exitCode: args[2].includes("the codex plugin stops this when they end")
        ? stored.get(`codex:tasks:${sessionId}:hold`)?.taskId ? 0 : 1 : options.watch === false ? 1 : 0, stdout: "123", stderr: "" };
      if (args.includes("ack") || args.includes("reported")) { acks.push(args); return { exitCode: 0, stdout: "{}", stderr: "" }; }
      if (args.includes("continued")) return options.asked?.(args), { exitCode: 0, stdout: JSON.stringify({ sessions: options.continued ?? {} }), stderr: "" };
      observed.push(init.cwd);
      if (args.includes('replay')) return { exitCode: 0, stdout: await options.replay(args), stderr: '' };
      if (threadRead) {
        const wait = threadRead;
        threadRead = null;
        await wait();
      }
      if (threads instanceof Error) throw threads;
      return { exitCode: 0, stdout: JSON.stringify({ threads: options.listThreads ? options.listThreads(init.cwd, threads)
        : init.cwd === workspaceRoot ? threads : [] }), stderr: "" };
    } },
    tool: { call: async (request) => options.toolCall ? options.toolCall(request) : assert.fail("no real monitors") },
    ...(options.submit && { prompt: { submit: options.submit } }),
    ui: { panes: async () => options.panes ?? [], open: async (request) => { if (options.open) await options.open(); opened.push(request); return request.focus ? options.focusResult ?? { isPlaced: true } : openResult; }, close: async () => {}, invalidate: (event) => { invalidations.push(event); }, log: (text, options) => (options?.to === "debug" ? debugLogs : logs).push(text), toast: (text) => toasts.push(text),
      notify: async (text) => { notices.push(text); if (options.notify) return options.notify(); return { isSent: true, channel: "terminal_bell" }; },
      focus: async (request) => { focusCalls.push(request); return {}; },
      scroll: (request) => {
        const syncInRender = inRender;
        scrollCalls.push({ ...request, syncInRender });
        if (options.onScroll) {
          return Promise.resolve(options.onScroll(request, {
            syncInRender,
            scroll: (offset, bodyRows, contentRows, kind = "plugin") => hooks.get("ui.scroll:")(
              engine,
              { requestId: "codex_tasks", offset, bodyRows, contentRows, origin: { kind } },
              async (event) => event,
            ),
          }));
        }
        return Promise.resolve();
      },
      resolve: () => Object.fromEntries(["Box", "Text", "Code", "Markdown", "Button", "Input"].map((key) => [key, element(key)])),
    },
  };
  registerTaskPane((event, matcher, callback) => hooks.set(`${event}:${matcher?.component ?? ""}`, callback ?? matcher), new Set(), undefined, options.push ?? false,
    options.tools, options.director, undefined, options.activitySummaries ?? false);
  // A round writes the ledger only when it changed, so one that changed nothing
  // is done once its queued work has drained.
  const settle = async (previous) => {
    for (let i = 0; i < 100; i++) {
      await new Promise((resolve) => setImmediate(resolve));
      if (writes > previous) return;
    }
  };
  await hooks.get("session.start:")(engine, { isInteractive: options.isInteractive ?? true }, async () => {});
  await settle(0);
  return {
    files, jobPath, viewPath, live, stored, listing, opened, logs, debugLogs, toasts, notices, invalidations, focusCalls, scrollCalls, statPaths, refusedReads, observed, acks, timers, writes: () => writes,
    autocomplete: async (text) => { const token = /\S*$/.exec(text)[0]; return hooks.get("prompt.autocomplete:")(engine,
      { text, token, cursor: text.length, start: text.length - token.length }, async () => ({ suggestions: [] })); },
    removeDir: (path) => { dirs.delete(path); },
    holdViewRead: (path = viewPath) => {
      viewReadPath = path;
      let started, release;
      const reading = new Promise((resolve) => { started = resolve; });
      const pending = new Promise((resolve) => { release = resolve; });
      viewRead = () => { started(); return pending; };
      return { reading, release };
    },
    holdThreadsRead: () => {
      let started, release;
      const reading = new Promise((resolve) => { started = resolve; });
      const pending = new Promise((resolve) => { release = resolve; });
      threadRead = () => { started(); return pending; };
      return { reading, release };
    },
    viewTick: (unchanged = false) => { if (!unchanged) mtime++; timers.get(500)(); },
    touch: () => { mtime++; },
    list: (value) => { threads = value === true ? listing : value; },
    tick: async () => { const previous = writes; timers.get(2000)?.(); await settle(previous); },
    advance: (ms) => { now += ms; },
    dispatched: async (command) => {
      await hooks.get("tool.call:")(engine, { command }, async () => ({ stdout: "STATUS: started JOB: new-job NAME: New job" }));
      await settle(writes);
    },
    band: async () => hooks.get("ui.render:AbovePrompt")(engine, { props: {} }, async () => {}),
    close: async (kind = "person") => hooks.get("ui.close:")(engine, { id: "codex_tasks", origin: { kind } }, async () => {}),
    end: async (reason = "resume") => hooks.get("session.end:")(engine, { reason }, async () => {}),
    prompt: async (event, next) => hooks.get("prompt.submit:")(engine, event, next),
    session: (value) => {
      sessionId = value;
      startedAt = now;
      files.set(jobPath, { ...files.get(jobPath), sessionId });
      listing[0].sessionIds = [sessionId];
    },
    goal: async (args, text) => { await hooks.get("command.run:")(engine, { command: "goal", args }, async () => ({ text })); await settle(writes); },
    startTurn: async () => hooks.get("turn.start:")(engine, {}, async () => {}),
    turn: async (reason = "answer") => hooks.get("turn.complete:")(engine, { reason }, async () => ({ text: "" })),
    focus: async (element) => hooks.get("ui.focus:")(engine, { requestId: "codex_tasks", element }, async (event) => event),
    scroll: async (offset, bodyRows, contentRows, kind = "person") => hooks.get("ui.scroll:")(engine,
      { requestId: "codex_tasks", offset, bodyRows, contentRows, origin: { kind } }, async (event) => event),
    command: async (args) => hooks.get("command.run:")(engine, { command: "codex:tasks", args }, async () => assert.fail("command escaped")),
    clockTick: async () => timers.get(1000)?.(),
    render: async () => {
      inRender = true;
      let result;
      try {
        result = hooks.get("ui.render:Pane")(engine, { requestId: "codex_tasks", props: { bodyColumns: 100 } }, async () => {});
      } finally {
        inRender = false;
      }
      return JSON.stringify(await result);
    },
    renderTree: async (props = {}, surface = "terminal") => {
      inRender = true;
      let result;
      try {
        result = hooks.get("ui.render:Pane")(engine, { surface, requestId: "codex_tasks", props: { bodyColumns: 100, ...props } }, async () => {});
      } finally {
        inRender = false;
      }
      return await result;
    },
  };
}

test("pane summaries run without blocking polling, restore their text, and discard an old session's reply", async () => {
  const stored = new Map();
  const replies = [Promise.withResolvers(), Promise.withResolvers()];
  const calls = [];
  const now = Date.now();
  const pane = await paneHarness(stored, undefined, "session", { now, activitySummaries: true,
    activityRun: request => { calls.push(JSON.parse(request.stdin)); return replies[calls.length - 1].promise; } });
  pane.live.lastMessage = { kind: "assistant", text: "正在核对 Monitor 退出条件", at: "" };
  pane.touch();
  await pane.tick();
  assert.equal(calls.length, 0);
  pane.advance(120000);
  await pane.tick();
  assert.equal(calls.length, 1);
  pane.advance(121000);
  await pane.tick();
  assert.equal(calls.length, 1, "polling still runs while this thread's request waits");
  replies[0].resolve({ exitCode: 0, stdout: JSON.stringify({ summary: "正在核对 Monitor 退出条件" }), stderr: "" });
  await pane.tick();
  assert.match(await pane.render(), /正在核对 Monitor 退出条件/);
  assert.match(await pane.render(), /"label":"1 Alpha task · Codex"/);
  pane.list(new Error("temporary listing failure"));
  await pane.tick();
  assert.match(await pane.render(), /正在核对 Monitor 退出条件/);
  pane.list(true);
  await pane.tick();
  pane.advance(120000);
  await pane.tick();
  assert.equal(calls.length, 1);
  assert.equal(stored.get("codex:tasks:session:activitySummaries")["record-a"].nextAt, now + 481000);
  let restoredCalls = 0;
  const restored = await paneHarness(stored, undefined, "session", { now: now + 362000, activitySummaries: true,
    activityRun: () => { restoredCalls++; return new Promise(() => {}); } });
  assert.match(await restored.render(), /正在核对 Monitor 退出条件/);
  restored.live.lastMessage = { kind: "assistant", text: "新的活动", at: "" };
  restored.touch();
  await restored.tick();
  assert.equal(restoredCalls, 0, "a skipped attempt's next time survives reload");
  // Restore gives the new instance ownership; the original no longer launches.
  pane.advance(120000);
  await pane.tick();
  assert.equal(calls.length, 1);
  const nextReplies = Promise.withResolvers();
  let activeCalls = 0;
  const active = await paneHarness(stored, undefined, "session", { activitySummaries: true,
    activityRun: () => { activeCalls++; return activeCalls === 1 ? nextReplies.promise : new Promise(() => {}); } });
  active.live.lastMessage = { kind: "assistant", text: "正在修复另一个条件", at: "" };
  active.touch(); active.advance(600000);
  await active.tick();
  assert.equal(activeCalls, 1);
  active.session("next");
  await active.command("");
  nextReplies.resolve({ exitCode: 0, stdout: JSON.stringify({ summary: "旧会话的摘要" }), stderr: "" });
  await active.tick();
  assert.doesNotMatch(await active.render(), /旧会话的摘要/);
});

test("subagent turns leave director bootstrap and completion polling alone", async () => {
  const hooks = new Map();
  registerTaskPane((event, matcher, callback) => hooks.set(event, callback ?? matcher));
  const scheduled = [];
  const engine = { clock: { after: (_ms, callback) => scheduled.push(callback) } };
  const next = async () => {};
  await hooks.get("turn.start")(engine, { agentId: "child" }, next);
  await hooks.get("turn.complete")(engine, { agentId: "child" }, next);
  assert.equal(scheduled.length, 0);
  await hooks.get("turn.start")(engine, {}, next);
  await hooks.get("turn.complete")(engine, {}, next);
  assert.equal(scheduled.length, 2);
});

test("task completion notifies once even when the notification channel fails", async () => {
  const pane = await paneHarness(new Map(), undefined, "session", { notify: async () => { throw new Error("channel failed"); } });
  pane.listing[0].status = "completed";
  pane.live.status = "completed";
  pane.live.activeRoundId = null;
  pane.live.endedAt = new Date().toISOString();
  pane.touch();
  await pane.tick();
  await pane.tick();
  assert.equal(pane.notices.length, 1);
  assert.match(pane.notices[0], /job.completed/);
  assert.equal(pane.stored.get("codex:tasks:session")["job-a"].terminal, "completed");
});

test("task selectors complete record IDs while messages complete only running job IDs", async () => {
  const pane = await paneHarness();
  const observed = pane.observed.length;
  for (const [text, id] of [["/codex:tasks Alp", "record-a"], ["/codex:tasks forget record", "record-a"], ["/codex:message Alp", "job-a"]]) {
    const result = await pane.autocomplete(text);
    assert.equal(result.suggestions[0].text, id);
    assert.equal(result.suggestions[0].label, "Alpha task");
  }
  assert.equal(pane.observed.length, observed, "completion reads the cached rows without a process call");
  assert.deepEqual((await pane.autocomplete("/codex:message job-a revise Alp")).suggestions, []);
  pane.live.pendingQuestion = { requestId: "request", text: "Choose", openedAt: "", expiresAt: null };
  pane.touch();
  await pane.tick();
  assert.deepEqual((await pane.autocomplete("/codex:message Alp")).suggestions, []);
  pane.live.status = "waiting-for-answer";
  pane.touch();
  await pane.tick();
  assert.deepEqual((await pane.autocomplete("/codex:message Alp")).suggestions, []);
});

test("an unplaced tasks command keeps its open control available", async () => {
  const pane = await paneHarness(new Map(), undefined, "session", { focusResult: { isPlaced: false, reason: "no-surface" } });
  assert.match((await pane.command("")).text, /no-surface/);
  assert.equal((await pane.band()).children[0].key, "codex_tasks_open");
});

test("pane rendering uses the cached clock without I/O", async () => {
  let reading = false;
  const pane = await paneHarness(new Map(), undefined, "session", { clockNow: () => assert.equal(reading, false) });
  reading = true;
  assert.match(await pane.render(), /Alpha task/);
});

test("an open pane starts a reloaded instance that got no interactive session.start", async () => {
  const pane = await paneHarness(new Map(), undefined, "session", { isInteractive: false });
  assert.doesNotMatch(await pane.render(), /Alpha task/);
  await waitFor(async () => (await pane.render()).includes("Alpha task"), "the pane rows after a render-started bootstrap", 2000);
});

test("store lock refusals do not interrupt pane controls and pending choices are retried", async () => {
  let locked = false;
  const pane = await paneHarness(new Map(), undefined, "session", { storeWrite: () => {
    if (locked) throw new Error("Lock file is already being held");
  } });
  locked = true;
  assert.match((await pane.command("")).text, /Alpha task/);
  assert.match((await pane.command("")).text, /closed/);
  assert.match((await pane.command("forget 1")).text, /forgot/);
  await pane.tick();
  assert.doesNotMatch(await pane.render(), /Alpha task/);
  await pane.close();
  locked = false;
  await pane.tick();
  assert.equal(pane.stored.get("codex:tasks:session:dismissed"), true);
  assert.deepEqual(pane.stored.get("codex:tasks:session:forgotten"), ["record-a"]);
  assert.deepEqual(pane.logs, []);
});

test("unreadable pane store falls back to live state without a startup error", async () => {
  const pane = await paneHarness(new Map(), undefined, "session", { storeRead: () => { throw new Error("store is unreadable"); } });
  assert.match((await pane.command("")).text, /Alpha task/);
  assert.deepEqual(pane.logs, []);
  assert.match(pane.debugLogs.join("\n"), /unreadable/);
});

test("pane discovers cross-repository jobs in the temp store without a command env export", async () => {
  const pane = await paneHarness(new Map(), undefined, "session", { fallback: true, workspaceRoot: "/work/other" });
  assert.match(await pane.render(), /Alpha task/);
  assert.ok(pane.observed.includes("/work/other"));
});

test("pane listings recover after five companion failures without a person-visible notice", async () => {
  for (const source of ["threads", "replay"]) {
    let failed = true;
    let replays = 0;
    const pane = await paneHarness(new Map(), undefined, "session", { replay: () => {
      replays++;
      if (failed) throw new Error("companion failed");
      return '{"type":"end","nextCursor":"0"}';
    } });
    if (source === "threads") pane.list(new Error("companion failed"));
    else pane.listing[0].historyAvailable = true;
    for (let i = 0; i < 5; i++) await pane.tick();
    const calls = source === "threads" ? pane.observed.length : replays;
    failed = false;
    pane.list(true);
    for (let i = 0; i < 16; i++) await pane.tick();
    assert.ok((source === "threads" ? pane.observed.length : replays) > calls, `${source} must be retried`);
    assert.deepEqual(pane.logs, []);
    assert.match(pane.debugLogs.join("\n"), /companion failed/);
  }
});

test("pane channel retries a request after its reply write fails", async () => {
  let fail = true;
  const pane = await paneHarness(new Map(), undefined, "session", { fileWrite: () => {
    if (fail) throw new Error("reply temporarily unwritable");
  } });
  const base = "/home/test/.claude/plugins/data/codex-tasks-pane/session";
  pane.files.set(`${base}.request.json`, { id: "retry", action: "list" });
  await pane.tick();
  fail = false;
  await pane.tick();
  assert.equal(pane.files.get(`${base}.reply.json`)?.id, "retry");
  assert.deepEqual(pane.logs, []);
});

test("a failed automatic pane open is retried on the next poll", async () => {
  let fail = true;
  const pane = await paneHarness(new Map(), undefined, "session", { open: () => {
    if (fail) throw new Error("pane temporarily unavailable");
  } });
  fail = false;
  await pane.tick();
  assert.equal(pane.opened.length, 1);
  assert.deepEqual(pane.logs, []);
});

test("session resume returns while a monitor stop never returns", async (t) => {
  const stop = Promise.withResolvers();
  t.after(stop.resolve);
  for (const reason of ["resume", "clear"]) {
    let monitors = 0;
    const stopped = [];
    const pane = await paneHarness(new Map(), undefined, "session", { watch: false, toolCall: request => {
      if (request.tool === "Monitor") return { result: { taskId: `monitor-${++monitors}` } };
      stopped.push(request.task_id);
      return stop.promise;
    } });
    let timer;
    await Promise.race([pane.end(reason), new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("session end waited for TaskStop")), 1000);
    })]).finally(() => clearTimeout(timer));
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(pane.stored.get("codex:tasks:session:retiredMonitors"), ["monitor-1"]);
    pane.session("next");
    await pane.command("");
    await pane.tick();
    assert.deepEqual(stopped, ["monitor-1"], reason);
    assert.equal(monitors, 2, "the next session's monitor runs while the old stop is pending");
  }
});

test("the pane reports completion once when the last job finishes before the Monitor expiry notice", async () => {
  const calls = [];
  const submitted = [];
  let finished = false;
  const pane = await paneHarness(new Map(), undefined, "session", {
    watch: false, push: true,
    submit: async ({ text }) => { submitted.push(text); return {}; },
    replay: () => [
      ...(finished ? [{ type: "job.completed", seq: "1", text: "done" }] : []),
      { type: "end", nextCursor: finished ? "done" : "start", committedSeq: finished ? "1" : "0" },
    ].map(JSON.stringify).join("\n"),
    toolCall: request => {
      calls.push(request);
      return { result: { taskId: `monitor-${calls.length}` } };
    },
  });
  assert.equal(calls.length, 1);
  const thread = { ...pane.listing[0], historyAvailable: true };
  pane.list([thread]);
  await pane.tick();
  await pane.startTurn();
  pane.advance(1800000);
  finished = true;
  pane.list([{ ...thread, status: "completed", live: false }]);
  pane.files.set(pane.jobPath, { ...pane.files.get(pane.jobPath), status: "completed" });
  pane.files.set(pane.viewPath, { ...pane.live, status: "completed", activeRoundId: null, endedAt: new Date().toISOString() });
  await pane.tick();
  assert.equal(calls.length, 1);
  assert.match(pane.toasts.join("\n"), /job.completed/);
  assert.deepEqual(submitted, [], "the director's turn is still running");
  await pane.turn();
  await pane.tick();
  const expiry = { origin: { kind: "task-notification" },
    text: '<task-notification><task-id>monitor-1</task-id><event>[Monitor expired after 30m with no events delivered. Re-arm it if you still need the watch.]</event></task-notification>' };
  await pane.prompt(expiry, async () => assert.fail("Monitor expiry reached the director"));
  await pane.tick();
  assert.equal(calls.length, 1);
  assert.deepEqual(submitted, ["Alpha task · job.completed: done"]);
});

test("an unreadable Monitor process only re-arms on an ending notice or at the cap", async (t) => {
  const cases = [
    ["terminal notice", '<status>completed</status><summary>Monitor "Codex job events in work" stream ended</summary>'],
    ["expiry notice", '<summary>Monitor event: "Codex job events in work"</summary><event>[Monitor timed out — re-arm if needed.]</event>'],
    ["timeout notice", '<summary>Monitor event: "Codex job events in work"</summary><event>[Monitor timed out. Re-arm it only if you have more to do before you reply; a few minutes after your reply a new watch is likely stopped, so tell the user what to check instead.]</event>'],
    ["timeout with stderr", '<summary>Monitor event: "Codex job events in work"</summary><event>[Monitor timed out with no events delivered. Its command wrote to stderr, which isn\'t delivered as events and may mean it failed: see `/tmp/monitor.output`. Re-arm if needed.]</event>'],
    ["age cap", null],
  ];
  for (const [name, ending] of cases) await t.test(name, async () => {
    const calls = [];
    let probes = 0;
    let monitors = 0;
    const reason = name === "expiry notice" ? /exit 2/ : /pgrep timed out/;
    const pane = await paneHarness(new Map(), undefined, "session", {
      pgrep: () => {
        probes++;
        if (name === "expiry notice") return { exitCode: 2, stdout: "", stderr: "" };
        throw new Error("pgrep timed out");
      },
      toolCall: request => {
        calls.push(request);
        return request.tool === "Monitor" ? { result: { taskId: `monitor-${++monitors}` } } : {};
      },
    });
    for (let i = 0; i < 2; i++) {
      pane.advance(20000);
      await pane.tick();
    }
    assert.equal(monitors, 1);
    assert.equal(pane.debugLogs.filter(text => reason.test(text)).length, 1);
    const probesBeforeEnd = probes;
    if (ending) {
      const notice = { origin: { kind: "task-notification" },
        text: `<task-notification><task-id>monitor-1</task-id>${ending}</task-notification>` };
      await pane.prompt(notice, async () => assert.fail("Monitor housekeeping reached the director"));
      await waitFor(() => monitors === 2, "replacement Monitor", 1000);
      await pane.prompt(notice, async () => assert.fail("duplicate Monitor housekeeping reached the director"));
    } else {
      pane.advance(1800000);
      await pane.tick();
    }
    await pane.tick();
    assert.equal(monitors, 2);
    assert.equal(probes, probesBeforeEnd);
    assert.deepEqual(calls.map(request => request.tool), ["Monitor", "TaskStop", "Monitor"]);
    assert.equal(calls[1].task_id, "monitor-1");
  });
});

test("an old replay cannot write its ledger into a new session", async () => {
  const entered = Promise.withResolvers();
  const replay = Promise.withResolvers();
  const pane = await paneHarness(new Map(), undefined, "session", { replay: () => {
    entered.resolve();
    return replay.promise;
  } });
  pane.listing[0].historyAvailable = true;
  const pending = pane.tick();
  await entered.promise;
  pane.session("next");
  pane.files.delete(pane.jobPath);
  pane.list([]);
  assert.match((await pane.command("")).text, /nothing dispatched/);
  replay.resolve('{"type":"end","nextCursor":"old-session"}');
  await pending;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(pane.stored.get("codex:tasks:next")?.["job-a"], undefined);
  assert.doesNotMatch(await pane.render(), /Alpha task/);
});

test("tasks opens and answers while the background companion never returns, then fills in", async (t) => {
  const blocked = Promise.withResolvers();
  t.after(() => blocked.resolve());
  const pane = await paneHarness(new Map(), { isPlaced: true }, "session", { threadRead: () => blocked.promise });
  const started = performance.now();
  let timeout;
  const reply = await Promise.race([pane.command(""), new Promise((_, reject) => {
    timeout = setTimeout(() => reject(new Error("tasks waited for the background poll")), 1000);
  })]).finally(() => clearTimeout(timeout));
  assert.match(reply.text, /job-a/, "the job file is visible before the companion returns");
  assert.ok(performance.now() - started < 1000);
  assert.equal(pane.opened.length, 1);
  assert.match((await pane.command("")).text, /closed/);
  assert.match((await pane.command("")).text, /job-a/);
  blocked.resolve();
  await pane.tick();
  assert.match(await pane.render(), /Alpha task/);
});

test("tasks refresh opens and answers before a pending poll, then rebuilds the pane", async (t) => {
  const pane = await paneHarness();
  const blocked = pane.holdThreadsRead();
  t.after(blocked.release);
  const pending = pane.tick();
  await blocked.reading;
  pane.list([]);
  let timeout;
  const reply = await Promise.race([pane.command("refresh"), new Promise((_, reject) => {
    timeout = setTimeout(() => reject(new Error("refresh waited for the background poll")), 1000);
  })]).finally(() => clearTimeout(timeout));
  assert.equal(reply.text, "Codex tasks · refreshing");
  assert.equal(pane.opened.at(-1).focus, true);
  blocked.release();
  await pending;
  await pane.tick();
  assert.doesNotMatch(await pane.render(), /Alpha task/);
});

test("refresh starts a new rebuild immediately and retains rows until it is ready or fails", async (t) => {
  isolateTestEnvironment(t);
  for (const outcome of ["ready", "failed"]) {
    const pane = await paneHarness();
    const old = pane.holdThreadsRead();
    t.after(old.release);
    const oldPoll = pane.tick();
    await old.reading;
    const fresh = pane.holdThreadsRead();
    t.after(fresh.release);
    const betaJob = pane.jobPath.replace("job-a.json", "job-b.json");
    const betaView = pane.viewPath.replace("record-a/", "record-b/");
    pane.files.set(betaJob, { id: "job-b", status: "running" });
    pane.files.set(betaView, { ...pane.live, jobId: "job-b", recordId: "record-b", label: "Beta task", activeRoundId: "job-b", latestRoundId: "job-b" });
    const listing = [{ ...pane.listing[0], id: "record-b", recordId: "record-b", jobId: "job-b", label: "Beta task", viewPath: betaView }];
    const result = outcome === "ready" ? listing : new Error("rebuild failed");
    pane.list(result);
    assert.equal((await pane.command("refresh")).text, "Codex tasks · refreshing");
    let timeout;
    const started = await Promise.race([fresh.reading.then(() => true), new Promise(resolve => {
      timeout = setTimeout(() => resolve(false), 1000);
    })]).finally(() => clearTimeout(timeout));
    assert.equal(started, true, "refresh does not join the held old poll");
    assert.match(await pane.render(), /Alpha task/, "the rebuilding pane keeps its previous rows");
    pane.list([{ ...pane.listing[0], status: "queued" }]);
    old.release();
    await oldPoll;
    await new Promise(resolve => setImmediate(resolve));
    pane.list(result);
    const requests = pane.observed.length;
    await pane.tick();
    assert.equal(pane.observed.length, requests, "the old poll cannot release the fresh poll's slot");
    assert.match(await pane.render(), /Alpha task/);
    const replacement = outcome === "ready" ? pane.holdViewRead(betaView) : null;
    if (replacement) t.after(replacement.release);
    fresh.release();
    if (replacement) {
      const reading = await Promise.race([replacement.reading.then(() => true), new Promise(resolve => {
        timeout = setTimeout(() => resolve(false), 1000);
      })]).finally(() => clearTimeout(timeout));
      assert.equal(reading, true);
      assert.match(await pane.render(), /Alpha task/, "old rows stay on screen while replacement files are being read");
      assert.doesNotMatch(await pane.render(), /Beta task/, "partial rebuilt rows stay off-screen");
      replacement.release();
    }
    for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve));
    const rendered = await pane.render();
    assert.match(rendered, outcome === "ready" ? /Beta task/ : /Alpha task/);
    if (outcome === "ready") assert.doesNotMatch(rendered, /Alpha task/, "rows are replaced only after the rebuilt view is loaded");
  }
});

test("tasks answers during a stalled bootstrap and retries without a startup failure notice", async () => {
  const hooks = new Map();
  const timers = [];
  const stored = new Map();
  const entered = Promise.withResolvers();
  const stalled = Promise.withResolvers();
  const sleeps = [];
  const opened = [];
  const retries = [];
  let firstRead = true;
  const engine = {
    plugin: { name: "codex", root: "/plugin" },
    session: { surfaces: async () => ["terminal"], cwd: async () => "/work", id: async () => "session", usage: async () => ({ startedAt: 0 }) },
    env: { get: async () => "/home/test" },
    clock: { now: async () => 0, every: (ms, fn) => timers.push([ms, fn]), after: (ms, fn) => ms ? retries.push(fn) : setImmediate(fn), sleep: (ms, { signal }) => {
      const wait = Promise.withResolvers();
      sleeps.push({ ms, signal, ...wait });
      signal.addEventListener("abort", () => wait.reject(signal.reason), { once: true });
      return wait.promise;
    } },
    store: { get: async (key) => {
      if (firstRead) {
        firstRead = false;
        entered.resolve();
        await stalled.promise;
      }
      return stored.get(key);
    }, set: async (key, value) => stored.set(key, value) },
    fs: {
      exists: async (path) => path === "/plugin/scripts/codex-companion.mjs"
        || path === "/home/test/.claude/skills/codex-director/scripts/codex-worker.sh",
      list: async () => [], stat: async () => ({}),
    },
    process: { run: async (args) => {
      assert.equal(args[0], "node", "bootstrap must not spawn companion discovery");
      assert.equal(args[1], "/plugin/scripts/codex-companion.mjs");
      return { exitCode: 0, stdout: '{"threads":[]}', stderr: "" };
    } },
    ui: { panes: async () => [], open: async (request) => { opened.push(request); return { isPlaced: true }; }, invalidate: () => {}, log: () => {} },
  };
  registerTaskPane((event, options, callback) => hooks.set(event, callback ?? options));
  const command = (args = "") => hooks.get("command.run")(engine, { command: "codex:tasks", args },
    async () => assert.fail("command escaped to Markdown"));
  const pending = command();
  let deadline;
  assert.equal((await Promise.race([pending, new Promise((_, reject) => {
    deadline = setTimeout(() => reject(new Error("command joined bootstrap")), 1000);
  })]).finally(() => clearTimeout(deadline))).text, "Codex tasks · starting");
  await entered.promise;
  assert.equal(sleeps[0].ms, 5000);
  sleeps[0].resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(stored.size, 0);
  assert.equal(timers.length, 0);

  assert.equal(retries.length, 1);
  retries[0]();
  for (let i = 0; i < 20 && !timers.length; i++) await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.match((await command("refresh")).text, /refreshing/);
  assert.equal(stored.get("codex:tasks:session:dismissed"), false);
  assert.equal(timers.length, 3);
  assert.ok(sleeps.every((wait) => wait.signal.aborted), "each host clock wait is cancelled");
  stalled.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(timers.length, 3, "the late first attempt installs no timers");
  assert.equal(opened.length, 2);
  assert.ok([...stored.keys()].every((key) => key.startsWith("codex:tasks:session")));
});

test("the tasks button follows placement and only a person's close stops automatic opens", async (t) => {
  for (const [name, result, close] of [
    ["unplaced", { isPlaced: false, reason: "unasked below 144 columns" }, "person"],
    ["placed", { isPlaced: true }, "person"],
    ["plugin close", { isPlaced: false, reason: "narrow terminal" }, "plugin"],
    ["engine unload", { isPlaced: false, reason: "narrow terminal" }, "unload"],
    ["command close", { isPlaced: false, reason: "narrow terminal" }, "command"],
  ]) {
    await t.test(name, async () => {
      const pane = await paneHarness(new Map(), result);
      const button = result?.isPlaced ? undefined : "codex_tasks_open";
      assert.equal((await pane.band())?.children[0].key, button);
      await pane.tick();
      await pane.tick();
      assert.equal(pane.opened.length, 1, "poll opens once while waiting for placement");
      assert.equal((await pane.band())?.children[0].key, button);
      await pane.render();
      assert.equal(await pane.band(), undefined, "Pane render proves the pane is drawn");
      if (close === "command") assert.match((await pane.command("")).text, /closed/);
      else await pane.close(close);
      assert.equal((await pane.band()).children[0].key, "codex_tasks_open");
      const blocked = close === "person" || close === "command";
      await pane.tick();
      await pane.tick();
      assert.equal(pane.opened.length, blocked ? 1 : 2, "only a person's close stops poll opens");
      if (blocked) assert.equal((await pane.band()).children[0].key, "codex_tasks_open");

      const reloaded = await paneHarness(pane.stored, result);
      const automatic = blocked ? 0 : 1;
      assert.equal(reloaded.opened.length, automatic, "the person's choice survives reload");
      assert.equal((await reloaded.band())?.children[0].key, blocked ? "codex_tasks_open" : button);
      await reloaded.tick();
      assert.equal(reloaded.opened.length, automatic);
      reloaded.session("new-session");
      await reloaded.tick();
      assert.equal(reloaded.opened.length, automatic + 1, "a new session allows automatic opens");
    });
  }
});

test("reload restores pane placement before its first render", async (t) => {
  for (const [isShown, isPlaced] of [[true, true], [true, false], [false, true]]) {
    await t.test(`shown ${isShown}, placed ${isPlaced}`, async () => {
      const pane = await paneHarness(new Map([["codex:tasks:session", { "job-a": {} }]]), undefined, "session", {
        panes: [{ id: "codex_tasks", title: "Codex tasks", isShown, isPlaced, isFocused: false }],
      });
      assert.equal(pane.opened.length, 0, "poll does not reopen an existing pane");
      const button = (await pane.band())?.children[0];
      assert.equal(button?.key, isShown && isPlaced ? undefined : "codex_tasks_open");
      if (isShown && isPlaced) assert.match((await pane.command("")).text, /closed/);
      else {
        await button.onPress();
        assert.equal(pane.opened.at(-1).focus, true);
        assert.equal(await pane.band(), undefined);
      }
    });
  }
});

test("a pane behind another plugin's comes forward for a new task and for the command", async () => {
  const options = {};
  const pane = await paneHarness(new Map(), { isPlaced: true }, "session", options);
  const behind = (value) => { options.panes = [{ id: "codex_tasks", title: "Codex tasks", isShown: !value, isPlaced: true, isFocused: false }]; };
  const round = async (jobId) => { pane.listing[0].jobId = jobId; await pane.tick(); };
  assert.equal(pane.opened.length, 1);
  behind(false);
  await round("job-b");
  assert.equal(pane.opened.length, 1, "a pane in view stays as it is");
  behind(true);
  await pane.tick();
  assert.equal(pane.opened.length, 1, "nothing new was dispatched");
  await round("job-c");
  assert.equal(pane.opened.length, 2);
  assert.equal(pane.opened[1].focus, undefined, "the keyboard stays with the prompt");
  assert.doesNotMatch((await pane.command("")).text, /closed/);
  assert.equal(pane.opened[2].focus, true);
  await pane.close();
  await round("job-d");
  assert.equal(pane.opened.length, 3, "a person's close still stops automatic opens");
});

test("reload and resumed sessions discover jobs from the session's first start", async (t) => {
  const now = Date.now();
  const startedAt = now - 3_600_000;
  for (const [name, jobEntry] of [["file", undefined], ["link", { kind: "other", isLink: true, mtimeMs: 0 }], ["directory", { kind: "dir", mtimeMs: 0 }]]) {
    await t.test(name, async () => {
      const options = { now, startedAt, mtime: now - 1_800_000, workspaceRoot: "/work/earlier", jobEntry };
      const stored = new Map([["codex:tasks:session:since", now - 60_000]]);
      const pane = await paneHarness(stored, undefined, "session", options);
      assert.ok(pane.observed.includes(options.workspaceRoot), "resuming finds an earlier job in another repository");
      assert.match(await pane.render(), /Alpha task/);
      assert.equal(pane.statPaths.includes(pane.jobPath), Boolean(jobEntry), "only entries without a file mtime need stat");
      const reloaded = await paneHarness(stored, undefined, "session", { ...options, now: now + 1_800_000 });
      assert.ok(reloaded.observed.includes(options.workspaceRoot), "reload does not advance the scan floor");
      assert.match(await reloaded.render(), /Alpha task/);
      const beforeSession = await paneHarness(new Map(), undefined, "session", { ...options, mtime: startedAt - 1 });
      assert.equal(beforeSession.observed.includes(options.workspaceRoot), false, "files from before the session are skipped");
    });
  }
});

test("asking to open a waiting or closed pane hides the button and clears the saved close", async (t) => {
  for (const source of ["button", "command"]) {
    for (const closed of [false, true]) {
      await t.test(`${source}: ${closed ? "closed" : "waiting"}`, async () => {
        const result = { isPlaced: false, reason: "narrow terminal" };
        let pane = await paneHarness(new Map(), result);
        if (closed) {
          await pane.render();
          await pane.close();
          pane = await paneHarness(pane.stored, result);
          assert.equal(pane.opened.length, 0);
        }
        const previous = pane.opened.length;
        if (source === "button") await (await pane.band()).children[0].onPress();
        else assert.match((await pane.command("")).text, /Alpha task/);
        assert.equal(pane.opened.length, previous + 1);
        assert.equal(pane.opened.at(-1).focus, true);
        assert.equal(await pane.band(), undefined);
        const reloaded = await paneHarness(pane.stored, result);
        assert.equal(reloaded.opened.length, 1, "an explicit open restores automatic opens across reload");
      });
    }
  }
});

test("live rows reconcile with disk even after dropping out or exhausting the query", async () => {
  for (const query of [[], new Error("listing failed")]) {
    for (const ending of ["legacy", "completed", "failed", "cancelled", "missing", "view", "inactive"]) {
      const pane = await paneHarness();
      assert.match(await pane.render(), /running/);
      if (ending === "legacy") {
        const legacyPath = pane.viewPath.replace("/thread-records/record-a/", "/job-history/job-a/");
        pane.files.set(legacyPath, { ...pane.live, recordId: undefined, label: "Legacy task" });
        pane.list([{ ...pane.listing[0], id: "job-a", recordId: "job-a", viewPath: legacyPath }]);
        await pane.tick();
        assert.match(await pane.render(), /Legacy task/);
      }
      pane.list(ending === "legacy" && !(query instanceof Error) ? true : query);
      if (query instanceof Error) for (let i = 0; i < 5; i++) await pane.tick();
      if (ending === "inactive") {
        pane.files.set(pane.viewPath, { ...pane.live, activeRoundId: null });
        pane.viewTick();
        await new Promise((resolve) => setImmediate(resolve));
      }
      if (ending === "missing") pane.files.delete(pane.jobPath);
      else if (ending === "view") pane.files.set(pane.viewPath, { ...pane.live, status: "completed", activeRoundId: null, endedAt: new Date().toISOString() });
      else pane.files.set(pane.jobPath, { ...pane.files.get(pane.jobPath), status: ["inactive", "legacy"].includes(ending) ? "completed" : ending, completedAt: new Date().toISOString() });
      await pane.tick();
      const rendered = await pane.render();
      assert.doesNotMatch(rendered, /running/, `${query}: ${ending}`);
      if (ending === "legacy") {
        assert.match(rendered, /completed/);
        if (query instanceof Error) assert.match(rendered, /Legacy task/);
        else {
          assert.doesNotMatch(rendered, /Legacy task/);
          assert.equal((rendered.match(/"key":"codex_tab_/g) ?? []).length, 1);
        }
      } else if (ending === "missing" || !(query instanceof Error)) assert.doesNotMatch(rendered, /Alpha task/);
      else assert.match(rendered, new RegExp(["view", "inactive"].includes(ending) ? "completed" : ending), `${query}: ${ending}`);
    }
  }
});

test("plain host errors remove pruned rows while unreadable files keep cached rows", async () => {
  for (const missing of ["job", "view", "unreadable"]) {
    // The hooks worker transports only the error message, without Node's code.
    const pane = await paneHarness(new Map(), undefined, "session", { plainFsErrors: true });
    assert.match(await pane.render(), /Alpha task/);
    const file = missing === "view" ? pane.viewPath : pane.jobPath;
    if (missing === "unreadable") pane.files.set(file, { fixturePadding: "x".repeat(4 * 1024 * 1024) });
    else pane.files.delete(file);
    // The companion can still list a pruned job from retained round receipts.
    // Keep that listing unchanged across successive polls.
    for (let poll = 0; poll < 2; poll++) {
      await pane.tick();
      const rendered = await pane.render();
      if (missing === "unreadable") assert.match(rendered, /Alpha task/, missing);
      else assert.doesNotMatch(rendered, /Alpha task/, missing);
    }
  }
});

test("large ACP results and history cannot hold a completed row behind replay backoff", async (t) => {
  const directory = makeTempDir("codex-pane-large-");
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const sized = (value, bytes) => {
    value.fixturePadding = "";
    value.fixturePadding = "x".repeat(bytes - Buffer.byteLength(JSON.stringify(value)));
    return value;
  };
  const put = (file, value) => {
    const target = path.join(directory, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, typeof value === "string" ? value : JSON.stringify(value));
  };
  for (const [jobBytes, viewBytes, seq, segmentBytes] of [
    [4373518, 277707, 43863, 40651680],
    [4923239, 333791, 49166, 45710896],
    [1024, 4194305, 1, 2048],
    [4373518, 4194305, 1, 2048],
  ]) {
    let failReplay = false;
    let replays = 0;
    const workspaceRoot = jobBytes > 4194304 && viewBytes > 4194304 ? "/work" : "/work/acp";
    const pane = await paneHarness(new Map(), undefined, "session", { workspaceRoot, replay: () => {
      replays++;
      if (failReplay) throw new Error("replay timed out");
      return '{"type":"end","nextCursor":"0"}';
    } });
    pane.listing[0].historyAvailable = true;
    failReplay = true;
    for (let i = 0; i < 5; i++) await pane.tick();
    assert.match(pane.debugLogs.join("\n"), /replay timed out/);
    const before = replays;
    const endedAt = new Date().toISOString();
    const job = sized({ ...pane.files.get(pane.jobPath), executor: "acp", status: "completed", completedAt: endedAt }, jobBytes);
    const live = sized({ ...pane.live, status: "completed", activeRoundId: null, endedAt,
      executor: { kind: "acp", label: "Qoder" }, rounds: [{ jobId: "job-a", sessionId: "session" }],
      history: { continuity: "complete", committedSeq: String(seq) } }, viewBytes);
    // A real on-disk observation fixture: history size does not affect thread discovery.
    const events = Array.from({ length: seq }, (_, i) => ({ seq: String(i + 1), jobId: "job-a", type: "message.delta", payload: { text: "x".repeat(700) } }));
    const batch = { events, sha256: "0".repeat(64) };
    events.at(-1).payload.text += "x".repeat(segmentBytes - Buffer.byteLength(JSON.stringify(batch)) - 1);
    batch.sha256 = createHash("sha256").update(JSON.stringify(events)).digest("hex");
    put("jobs/job-a.json", job);
    put("job-index/job-a.json", { schemaVersion: 1, jobId: "job-a", roundId: "job-a", recordId: "record-a" });
    put("thread-records/record-a/live-view.json", live);
    put("thread-records/record-a/manifest.json", { schemaVersion: 1, recordId: "record-a", streamId: "fixture",
      committedSeq: String(seq), earliestSeq: "1", segments: [{ file: "000001.events", bytes: segmentBytes, firstSeq: "1", lastSeq: String(seq) }] });
    put("thread-records/record-a/segments/000001.events", `${JSON.stringify(batch)}\n`);
    const [{ thread }] = await observationThreads(directory);
    assert.equal(thread.status, "completed");
    pane.list([{ ...thread, viewPath: pane.viewPath }]);
    pane.files.set(pane.jobPath, job);
    pane.files.set(pane.viewPath, live);
    pane.viewTick(true);
    await new Promise(resolve => setImmediate(resolve));
    const timely = await pane.render();
    const listed = pane.observed.length;
    pane.touch();
    await pane.tick();
    if (jobBytes > 4194304 && workspaceRoot !== "/work") {
      assert.equal(pane.observed.slice(listed).includes(workspaceRoot), false, "oversized jobs drop a foreign root from discovery");
    }
    if (jobBytes <= 4194304 || viewBytes <= 4194304) assert.doesNotMatch(timely, /running/, "the independent view tick must settle readable terminal status");
    assert.equal(replays, before, "terminal status must bypass replay backoff");
    assert.ok(pane.refusedReads.length > 0, "exercise the host's actual byte limit");
    assert.match(await pane.render(), /completed/);
    assert.doesNotMatch(await pane.render(), /running/);
  }
});

test("discovery shows an unbound continuation on the original task row", async (t) => {
  isolateTestEnvironment(t);
  for (const status of ["queued", "running"]) {
    const pane = await paneHarness(new Map(), undefined, "session", { jobEntry: { name: "resume.json" } });
    const endedAt = new Date().toISOString();
    Object.assign(pane.live, { status: "failed", activeRoundId: null, endedAt });
    Object.assign(pane.files.get(pane.jobPath), { status: "failed", completedAt: endedAt });
    pane.files.set(pane.jobPath.replace("job-a.json", "resume.json"), {
      id: "resume", sessionId: "session", workspaceRoot: "/work", recordId: "record-a", status,
    });
    pane.touch();
    await pane.tick();
    const rendered = await pane.render();
    assert.match(rendered, /codex_tab_record-a/);
    assert.doesNotMatch(rendered, /codex_tab_resume|failed/);
    assert.match(rendered, status === "running" ? / · running"/ : / · 1 queued"/);
    if (status !== "running") continue;

    const index = pane.jobPath.replace("jobs/job-a.json", "job-index/resume.json");
    pane.files.set(index, { schemaVersion: 1, jobId: "resume", roundId: "resume", recordId: "record-a" });
    Object.assign(pane.live, { status, activeRoundId: "resume", latestRoundId: "resume", endedAt: null });
    pane.touch();
    const indexRead = pane.holdViewRead(index);
    const scan = pane.tick();
    await indexRead.reading;
    const duringIndex = await pane.render();
    const viewRead = pane.holdViewRead();
    indexRead.release();
    await viewRead.reading;
    const duringView = await pane.render();
    viewRead.release();
    await scan;
    const frames = [["reading index", duringIndex], ["reading view", duringView], ["bound", await pane.render()]];
    assert.deepEqual(frames.filter(([, frame]) => !/ · running"/.test(frame) || /failed|codex_tab_resume/.test(frame))
      .map(([stage]) => stage), []);
  }
});

test("queued follow-up rounds share the running task row through handoff and pane controls", async () => {
  for (const count of [1, 2]) {
    const base = "/home/test/.claude/plugins/data/codex/state/main";
    const queued = Array.from({ length: count }, (_, i) => ({ id: `follow-up-${i}`, recordId: "record-a",
      executor: "acp", executorSessionId: "acp-session", sessionId: "session", workspaceRoot: "/work",
      status: "queued", label: `Follow-up task ${i}`, createdAt: new Date(Date.now() + i).toISOString(),
      request: { prompt: `Internal context\n---- Brief ----\nFollow-up instruction ${i}` } }));
    const pane = await paneHarness(new Map(), undefined, "session", {
      preset: queued.map(job => [`${base}/jobs/${job.id}.json`, job]),
      fsList: (directory, files) => directory.endsWith("plugins/data") ? [{ kind: "dir", name: "codex" }]
        : directory.endsWith("/state") ? [{ kind: "dir", name: "main" }]
        : directory.endsWith("/jobs") ? [...files.keys()].filter(file => file.startsWith(`${directory}/`))
          .map(file => ({ kind: "file", name: file.split("/").at(-1), mtimeMs: Date.now(), isLink: false })) : [],
    });
    pane.live.executor = { kind: "acp", label: "Qoder" };
    pane.live.rounds = [{ jobId: "job-a", label: "Alpha task" }];
    pane.touch();
    await pane.tick();
    const row = async (status, pending, label) => {
      const rendered = await pane.render();
      const tabs = JSON.parse(rendered).children[0].children.filter(item => item.children?.[1]?.key?.startsWith("codex_tab_"));
      assert.deepEqual(tabs.map(tab => tab.children[1].key), ["codex_tab_record-a"]);
      assert.match(tabs[0].children[1].label, new RegExp(`^1 ${label}(?: ·|$)`));
      const state = status === "queued" ? `${pending} queued` : `${status}${pending ? ` · ${pending} queued` : ""}`;
      assert.match(JSON.stringify(tabs), new RegExp(` · ${state}"`));
      assert.match(rendered, /Qoder/);
      for (const [i, job] of queued.entries()) {
        assert.equal((rendered.match(new RegExp(`Follow-up instruction ${i}`, "g")) ?? []).length, 1);
      }
      assert.doesNotMatch(rendered, /Internal context/);
      if (!pending) assert.doesNotMatch(rendered, /queued/);
    };
    await row("running", count, "Alpha task");
    assert.equal((await pane.command("1")).text, "Codex tasks · Alpha task");
    assert.equal((await pane.command("Alpha")).text, "Codex tasks · Alpha task");
    assert.equal((await pane.focus("codex_tab_record-a")).element, "codex_tab_record-a");
    assert.deepEqual((await pane.autocomplete("/codex:tasks Alpha")).suggestions.map(item => item.text), ["record-a"]);
    for (const [i, job] of queued.entries()) {
      const previous = pane.live.activeRoundId;
      Object.assign(pane.files.get(`${base}/jobs/${previous}.json`), { status: "completed", completedAt: new Date().toISOString() });
      Object.assign(pane.live, { status: "completed", activeRoundId: null, endedAt: new Date().toISOString() });
      pane.listing[0].status = "queued";
      pane.touch();
      await pane.tick();
      await row("queued", count - i, i ? queued[i - 1].label : "Alpha task");
      job.status = "running";
      pane.files.set(`${base}/job-index/${job.id}.json`, { schemaVersion: 1, jobId: job.id, roundId: job.id, recordId: "record-a" });
      Object.assign(pane.live, { status: "running", label: job.label, activeRoundId: job.id, latestRoundId: job.id, endedAt: null });
      pane.live.rounds.push({ jobId: job.id, label: job.label, prompt: `Follow-up instruction ${i}`, firstSeq: String(i + 1), lastSeq: String(i + 1) });
      Object.assign(pane.listing[0], { jobId: job.id, status: "running" });
      pane.touch();
      await pane.tick();
      await row("running", count - i - 1, job.label);
      assert.equal((await pane.command(job.label)).text, `Codex tasks · ${job.label}`);
      for (const [command, id] of [["tasks", "record-a"], ["message", job.id]]) {
        assert.deepEqual((await pane.autocomplete(`/codex:${command} Follow-up`)).suggestions.map(item => ({ text: item.text, label: item.label })),
          [{ text: id, label: job.label }]);
        assert.deepEqual((await pane.autocomplete(`/codex:${command} Alpha`)).suggestions, []);
      }
    }
    assert.equal((await pane.command("forget 1")).text, `Codex tasks · forgot ${queued.at(-1).label}`);
    await pane.tick();
    assert.doesNotMatch(await pane.render(), /codex_tab_/);
    assert.deepEqual(pane.stored.get("codex:tasks:session:forgotten"), ["record-a"]);
  }
});

test("an older queued listing cannot roll an active round back", async (t) => {
  isolateTestEnvironment(t);
  const pane = await paneHarness();
  pane.list([{ ...pane.listing[0], status: "queued" }]);
  await pane.tick();
  assert.match(await pane.render(), /running/);
  assert.doesNotMatch(await pane.render(), /queued/);
});

test("the independent view timer redraws only a changed view and reconciles a job while a poll waits", async (t) => {
  isolateTestEnvironment(t);
  const pane = await paneHarness();
  await pane.tick();
  const drawn = pane.invalidations.length;
  for (const unchanged of [true, false]) {
    pane.viewTick(unchanged);
    await new Promise(resolve => setImmediate(resolve));
  }
  await pane.tick();
  assert.equal(pane.invalidations.length, drawn, "a running view that came back the same must not redraw");
  const held = pane.holdThreadsRead();
  const polling = pane.tick();
  await held.reading;
  pane.files.set(pane.jobPath, { ...pane.files.get(pane.jobPath), status: "completed", completedAt: new Date().toISOString() });
  pane.viewTick(true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(pane.invalidations.length, drawn + 1);
  assert.match(await pane.render(), /completed/);
  assert.doesNotMatch(await pane.render(), /running/);
  held.release();
  await polling;
});

test("discovery drops seventy old roots and finds a piped dispatch while the current poll waits", async (t) => {
  isolateTestEnvironment(t);
  const now = Date.now();
  const base = "/home/test/.claude/plugins/data/codex/state";
  const old = Array.from({ length: 70 }, (_, i) => `/work/old-${i}`);
  const pane = await paneHarness(new Map(), undefined, "session", {
    now, dirs: [...old, "/work/new"],
    fsList: (directory, files) => {
      if (directory.endsWith("plugins/data")) return [{ kind: "dir", name: "codex" }];
      if (directory === `${base}`) return ["main", "new", ...old.map((_, i) => `old-${i}`)].map(name => ({ kind: "dir", name }));
      if (!directory.endsWith("/jobs")) return [];
      if (directory.includes("/old-")) {
        const id = directory.split("/").at(-2);
        files.set(`${directory}/${id}.json`, { id, sessionId: "session", workspaceRoot: `/work/${id}`, status: "completed", completedAt: new Date(now - 3600000).toISOString() });
      }
      return [...files.keys()].filter(file => file.startsWith(`${directory}/`)).map(file => ({ kind: "file", name: file.split("/").at(-1), mtimeMs: now, isLink: false }));
    },
  });
  assert.equal(pane.observed.some(root => old.includes(root)), false, "old roots never spawn a listing");
  const held = pane.holdThreadsRead();
  const polling = pane.tick();
  await held.reading;
  pane.files.set(`${base}/new/jobs/new-job.json`, { id: "new-job", label: "New job", sessionId: "session", workspaceRoot: "/work/new",
    status: "queued", createdAt: new Date(now).toISOString(), executor: "acp", request: { executorCommand: "/usr/local/bin/agy" } });
  await pane.tick();
  assert.match(await pane.render(), /New job · Antigravity/, "the independent discovery timer shows the ACP executor before binding");
  await pane.dispatched("bash dispatch.sh dispatch < brief | tr '\\n' ' '; cd /work; git status");
  assert.match(await pane.render(), /New job/);
  assert.match(await pane.render(), /queued/);
  const acpView = { ...pane.live, jobId: "new-job", label: "New job", executor: { kind: "acp", label: "Antigravity" } };
  pane.files.set(`${base}/new/job-history/new-job/live-view.json`, { ...acpView, recordId: undefined, activeRoundId: undefined, latestRoundId: undefined, history: { continuity: "legacy", committedSeq: "0" } });
  await pane.dispatched("bash dispatch.sh dispatch < brief");
  pane.files.set(`${base}/new/job-index/new-job.json`, { schemaVersion: 1, jobId: "new-job", roundId: "new-job", recordId: "record-new" });
  pane.files.set(`${base}/new/thread-records/record-new/live-view.json`, { ...acpView, recordId: "record-new", activeRoundId: "new-job", latestRoundId: "new-job" });
  pane.files.set(`${base}/new/jobs/new-job.json`, { ...pane.files.get(`${base}/new/jobs/new-job.json`), status: "running" });
  await pane.dispatched("bash dispatch.sh dispatch < brief | tr '\\n' ' '");
  const rendered = await pane.render();
  assert.match(rendered, /codex_tab_record-new/);
  assert.match(rendered, /New job · Antigravity/);
  assert.doesNotMatch(rendered, /codex_tab_new-job/, "binding replaces the provisional row even at the same job mtime");
  held.release();
  await polling;
});

test("an idle pane lists threads every thirty seconds and a dispatch tool call lists at the next poll", async () => {
  let dispatched = false;
  const tools = { pending: false, context: null };
  const h = await paneHarness(new Map(), undefined, "session", { tools,
    // No job file names this session, so discovery finds nothing to show.
    fsList: (path) => path.endsWith("plugins/data") ? [{ kind: "dir", name: "codex" }]
      : path.endsWith("/state") ? [{ kind: "dir", name: "main" }] : [],
    listThreads: (_cwd, threads) => dispatched ? threads : [] });
  const first = h.observed.length;
  assert.equal(first, 1, "the first poll lists");
  h.advance(2000);
  await h.tick();
  h.advance(2000);
  await h.tick();
  assert.equal(h.observed.length, first, "idle polls inside thirty seconds start no companion");
  h.advance(30_000);
  await h.tick();
  assert.equal(h.observed.length, first + 1, "an idle pane still lists every thirty seconds");
  dispatched = true;
  tools.pending = true;
  h.advance(2000);
  await h.tick();
  assert.equal(h.observed.length, first + 2, "the dispatch tool's mark lists at the next poll");
  await waitFor(async () => (await h.render()).includes("Alpha task"), "the dispatched row", 2000);
  h.advance(2000);
  await h.tick();
  assert.equal(h.observed.length, first + 3, "a pane with a task lists every poll again");
});

test("the ledger is written only when it changed, and a failed write is retried without a log line", async () => {
  const pane = await paneHarness(new Map(), undefined, "session", { failWrites: 1 });
  assert.equal(pane.stored.has("codex:tasks:session"), false);
  assert.deepEqual(pane.logs, []);
  assert.match(pane.debugLogs.join("\n"), /Lock file is already being held/);
  await pane.tick();
  assert.deepEqual(pane.stored.get("codex:tasks:session"), { "job-a": {} });
  await pane.tick();
  assert.equal(pane.writes(), 1);
});

test("a repository deleted after its jobs ran stops being polled without a log line", async () => {
  const pane = await paneHarness();
  pane.removeDir("/work");
  for (let i = 0; i < 5; i++) await pane.tick();
  assert.deepEqual(pane.logs, []);
});

test("forget uses task selectors and stays hidden until refresh rebuilds from disk", async () => {
  for (const selector of ["1", "aLpHa"]) {
    const pane = await paneHarness();
    const before = JSON.stringify([...pane.files]);
    assert.match((await pane.command(selector)).text, /Alpha task/);
    assert.match((await pane.command(`forget ${selector}`)).text, /forgot/i);
    await pane.tick();
    assert.doesNotMatch(await pane.render(), /Alpha task/);
    assert.equal(JSON.stringify([...pane.files]), before);
    assert.match((await pane.command("refresh")).text, /refresh/i);
    await pane.tick();
    await pane.tick();
    assert.match(await pane.render(), /Alpha task/);
    assert.match((await pane.command("forget absent")).text, /No task matches/);
    assert.match((await pane.command("forget")).text, /Usage/);
    pane.list([]);
    assert.match((await pane.command("refresh")).text, /refresh/i);
    await pane.tick();
    await pane.tick();
    assert.doesNotMatch(await pane.render(), /Alpha task/);
  }
});

test("the pane answers shell requests to list, forget and refresh through the channel files", async () => {
  const stored = new Map();
  let pane = await paneHarness(stored);
  const dir = "/home/test/.claude/plugins/data/codex-tasks-pane";
  const ask = async (id, action, target) => {
    pane.files.set(`${dir}/session.request.json`, { id, action, target });
    pane.touch();
    await pane.tick();
    for (let i = 0; i < 100 && pane.files.get(`${dir}/session.reply.json`)?.id !== id; i++) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    return pane.files.get(`${dir}/session.reply.json`);
  };
  const listed = await ask("1", "list");
  assert.deepEqual(listed.rows.map(({ n, id, status, job }) => [n, id, status, job]), [[1, "record-a", "running", pane.jobPath]]);
  assert.match((await ask("2", "forget", "absent")).text, /no task matches/);
  const forgot = await ask("3", "forget", "job-a");
  assert.match(forgot.text, /forgot Alpha task/);
  assert.deepEqual(forgot.rows, []);
  // Hidden rows stay hidden in the instance a reload starts.
  pane = await paneHarness(stored);
  assert.doesNotMatch(await pane.render(), /Alpha task/);
  const refreshed = await ask("4", "refresh");
  assert.match(refreshed.text, /refreshed · 1 tasks/);
  assert.deepEqual(refreshed.forgotten, []);
});

test("askPane waits for the pane's reply and marks rows the disk has already ended", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pane-channel-"));
  const job = path.join(dir, "task-a.json");
  fs.writeFileSync(job, JSON.stringify({ status: "completed" }));
  const pane = setInterval(() => {
    try {
      const { id, action, target } = JSON.parse(fs.readFileSync(path.join(dir, "s.request.json"), "utf8"));
      assert.deepEqual([action, target], ["forget", "2"]);
      fs.writeFileSync(path.join(dir, "s.reply.json"), JSON.stringify({ id, text: "forgot b", forgotten: ["b"], rows: [
        { n: 1, id: "a", label: "Alpha", status: "running", job, view: null },
        { n: 2, id: "c", label: "Gamma", status: "running", job: path.join(dir, "gone.json"), view: null },
      ] }));
    } catch {}
  }, 20);
  try {
    const reply = await askPane("s", "forget", "2", { dir, pollMs: 20 });
    assert.deepEqual(reply.rows.map((row) => row.disk), ["completed", "missing"]);
    const text = renderPaneReply("s", reply);
    assert.match(text, /1 Alpha · pane running · disk completed · STALE/);
    assert.match(text, /2 Gamma · pane running · disk missing · STALE/);
    assert.match(text, /hidden by forget: b/);
    await assert.rejects(askPane("absent", "list", "", { dir, timeoutMs: 100, pollMs: 20 }), /did not answer/);
    assert.equal(fs.existsSync(path.join(dir, "absent.request.json")), false);
  } finally {
    clearInterval(pane);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("refresh or pruning discards an old concurrent view read", async () => {
  for (const source of ["poll", "view", "prune"]) {
    const pane = await paneHarness();
    const read = pane.holdViewRead();
    const pending = source === "poll" ? pane.tick() : pane.viewTick();
    await read.reading;
    pane.list([]);
    const refreshed = source === "prune" ? pane.tick() : pane.command("refresh");
    if (source !== "poll") await refreshed;
    read.release();
    await pending;
    await refreshed;
    await pane.tick();
    await new Promise((resolve) => setImmediate(resolve));
    assert.doesNotMatch(await pane.render(), /Alpha task/, source);
  }
});

test("a session moved to the background takes over its jobs; a branch copy does not", async (t) => {
  isolateTestEnvironment(t);
  const projects = path.join(makeTempDir(), "projects", "-work");
  fs.mkdirSync(projects, { recursive: true });
  process.env.CLAUDE_CONFIG_DIR = path.dirname(path.dirname(projects));
  const [moved, background, original, branch] = ["1", "2", "3", "4"].map((digit) => `${digit.repeat(8)}-0000-4000-8000-000000000000`);
  const row = (value) => `${JSON.stringify(value)}\n`;
  // Left arrow: Claude Code ends the old transcript with continued-in (chunk-vr3fdvn1 zFe/dLi).
  fs.writeFileSync(path.join(projects, `${moved}.jsonl`), [{ type: "user", sessionId: moved }, { type: "assistant", sessionId: moved },
    { type: "continued-in", sessionId: moved, continuedInSessionId: background }, { type: "last-prompt", sessionId: moved }].map(row).join(""));
  // /branch copies the conversation and leaves the original untouched.
  for (const id of [background, original, branch]) fs.writeFileSync(path.join(projects, `${id}.jsonl`), row({ type: "user", sessionId: id }));
  const cwd = makeTempDir();
  for (const [id, sessionId] of [["job-moved", moved], ["job-original", original]]) {
    writeJobFile(cwd, id, { id, workspaceRoot: cwd, sessionId, status: "running", pid: process.pid, directorPush: true });
    const directory = path.join(resolveStateDir(cwd), "job-history", id);
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, "live-view.json"), JSON.stringify({ schemaVersion: 1, jobId: id, status: "running", history: { continuity: "legacy" } }));
  }
  const owners = Object.fromEntries((await observationThreads(resolveStateDir(cwd))).map(({ thread }) => [thread.jobId, thread.sessionIds]));
  assert.deepEqual(owners, { "job-moved": [moved, background], "job-original": [original] });
  const stored = (id) => readStoredJob(cwd, id);
  assert.equal(directorEvent(stored("job-moved"), "job.completed", {}, resolveStateDir(cwd)).sessionId, background);
  assert.equal(directorEvent(stored("job-original"), "job.completed", {}, resolveStateDir(cwd)).sessionId, original);

  // The pane finds the job's workspace from a job file that names the old session.
  const base = "/home/test/.claude/plugins/data/codex/state/main";
  const preset = [[`${base}/jobs/job-a.json`, { id: "job-a", sessionId: "old", workspaceRoot: "/other", status: "running" }]];
  for (const [latest, shown] of [["new", true], ["old", false]]) {
    let asked = 0;
    const pane = await paneHarness(new Map(), undefined, "new", { workspaceRoot: "/other", preset, continued: { old: latest }, asked: () => asked++ });
    await pane.tick();
    assert.equal(/Alpha task/.test(await pane.render()), shown, latest);
    // Discovery runs every two seconds; another session is asked about once.
    pane.timers.get(2000)();
    await pane.tick();
    assert.equal(asked, 1, latest);
  }
});

test("orphan status and fallback pane rows follow the job instead of freezing the view", async (t) => {
  isolateTestEnvironment(t);
  for (const [status, dead] of [["running", true], ["queued", true], ["running", false], ["completed", false]]) {
    for (const source of ["status", "threads"]) {
      const cwd = makeTempDir();
      const job = { id: "job-a", workspaceRoot: cwd, status, pid: dead ? 2147483647 : process.pid };
      writeJobFile(cwd, job.id, job);
      const directory = path.join(resolveStateDir(cwd), "job-history", job.id);
      fs.mkdirSync(directory, { recursive: true });
      const legacy = { schemaVersion: 1, jobId: job.id, status: "queued", history: { continuity: "legacy" } };
      fs.writeFileSync(path.join(directory, "live-view.json"), JSON.stringify(legacy));
      const expected = dead ? "failed" : status;
      if (source === "status") {
        const reported = buildSingleJobSnapshot(cwd, job.id).job;
        assert.equal(reported.status, expected);
        if (dead) {
          assert.equal(reported.errorMessage, "owner process exited");
          assert.equal(readStoredJob(cwd, job.id).pid, null);
        }
      }
      const [{ thread }] = await observationThreads(resolveStateDir(cwd));
      assert.equal(thread.status, expected, `${source}/${status}/${dead}`);
      const pane = await paneHarness();
      pane.files.set(pane.viewPath, { ...pane.live, status: "queued", history: { continuity: "legacy" } });
      pane.files.set(pane.jobPath, { ...job, ...(source === "status" ? readStoredJob(cwd, job.id) : {}) });
      pane.list(pane.listing.map((entry) => ({ ...entry, status: thread.status })));
      await pane.tick();
      assert.match(await pane.render(), new RegExp(expected), `${source}/${status}/${dead}`);
      if (dead || status === "completed") assert.doesNotMatch(await pane.render(), /running|queued/);
    }
  }
});

test("terminal receipts do not seed rows or prevent disk reconciliation", async () => {
  for (const status of ["running", "queued"]) {
    const stored = new Map([["codex:tasks:session", { "job-a": { terminal: "completed" } }]]);
    const pane = await paneHarness(stored);
    // The receipt is notification bookkeeping, not a rendered row or its status.
    assert.match(await pane.render(), /running/);
    pane.list(pane.listing.map((thread) => ({ ...thread, status })));
    pane.files.set(pane.jobPath, { ...pane.files.get(pane.jobPath), status: "completed", completedAt: new Date().toISOString() });
    await pane.tick();
    assert.match(await pane.render(), /completed/);
    assert.doesNotMatch(await pane.render(), /running|queued/);
  }
});

test("a cursor rebuilt after reload does not replay a terminal already in history", async () => {
  // After /reload-plugins the ledger can come back without this job, and the
  // cursor is rebuilt from the round's first event. A follow-up queued on the
  // thread lists it as queued while its latest round is the one that failed.
  const failed = { type: "job.failed", seq: "3", text: "old failure" };
  let pages = [[{ type: "job.started", seq: "1" }, { type: "director.notified", seq: "2", text: "old note" }, failed]];
  let committedSeq = "3";
  const afters = [];
  const pane = await paneHarness(new Map(), undefined, "session", { replay: (args) => {
    const at = args.indexOf("--after");
    afters.push(at < 0 ? null : args[at + 1]);
    const events = pages.shift() ?? [];
    return [...events, { type: "end", nextCursor: `c${events.at(-1)?.seq ?? committedSeq}`, committedSeq }]
      .map((row) => JSON.stringify(row)).join("\n");
  } });
  pane.list([{ ...pane.listing[0], status: "queued", historyAvailable: true }]);
  await pane.tick();
  assert.deepEqual(pane.toasts.filter((text) => /job\.failed/.test(text)), [], "history is not news");
  assert.equal(pane.stored.get("codex:tasks:session")?.["job-a"]?.cursor, "c3");
  assert.equal(afters.at(-1), null, "the first read rebuilt the cursor from the start");

  // An ending committed after the rebuild is still reported once.
  pages = [[{ type: "job.started", seq: "4" }, { type: "job.failed", seq: "5", text: "new failure" }]];
  committedSeq = "5";
  pane.list([{ ...pane.listing[0], status: "running", historyAvailable: true }]);
  await pane.tick();
  assert.deepEqual(pane.toasts.filter((text) => /job\.failed/.test(text)), ["Alpha task · job.failed: new failure"]);
  assert.equal(afters.at(-1), "c3");
});

test("an ending reported from the view is not reported again when its event is replayed", async () => {
  let pages = [];
  const pane = await paneHarness(new Map(), undefined, "session", { replay: () => {
    const events = pages.shift() ?? [];
    return [...events, { type: "end", nextCursor: `c${events.at(-1)?.seq ?? "0"}`, committedSeq: events.at(-1)?.seq ?? "0" }]
      .map((row) => JSON.stringify(row)).join("\n");
  } });
  pane.list([{ ...pane.listing[0], historyAvailable: true }]);
  await pane.tick();
  // The view says the job is over before its job.completed is committed.
  Object.assign(pane.live, { status: "completed", activeRoundId: null, endedAt: new Date().toISOString(),
    lastMessage: { kind: "assistant", text: "done", at: "" } });
  pane.touch();
  pane.viewTick();
  await pane.tick();
  pages = [[{ type: "job.completed", seq: "7" }]];
  pane.list([{ ...pane.listing[0], status: "completed", historyAvailable: true }]);
  await pane.tick();
  await pane.tick();
  assert.equal(pane.toasts.filter((text) => /job\.completed/.test(text)).length, 1, pane.toasts.join("\n"));
});

test("confirmed channels retain fallback only for undeclared producers", async () => {
  for (const [kind, declared] of [["codex", true], ["codex", false], ["codex", undefined], ["acp", true]]) {
    let replays = 0
    const calls = []
    const now = Date.now()
    const pane = await paneHarness(new Map(), undefined, "session", { ppid: "4242", push: true, watch: false, now,
      preset: [["/tmp/codex-channel/4242.confirmed.json", { sessionId: "session", until: now + 60000 }]],
      toolCall: async request => { calls.push(request.tool); return { result: { taskId: "fallback-monitor" } } },
      replay: () => {
        replays++
        return [
          { type: "question.opened", seq: "1", payload: { requestId: "old-q" }, text: "request=old-q ids=source: Which?" },
          { type: "end", nextCursor: "c1", committedSeq: "1" },
        ].map(JSON.stringify).join("\n")
      } })
    pane.live.executor = { kind, label: kind }
    pane.live.pendingQuestion = { requestId: "old-q", text: "Which?", openedAt: "", expiresAt: null }
    pane.touch()
    pane.viewTick()
    pane.listing[0].historyAvailable = true
    pane.listing[0].directorPush = declared
    await pane.tick()
    assert.equal(replays > 0, declared !== true)
    assert.equal(pane.toasts.some(text => text.includes('request=old-q')), declared !== true)
    assert.equal(calls.filter(tool => tool === 'Monitor').length, declared !== true ? 1 : 0)
    assert.equal(pane.acks.length, 0)
    assert.deepEqual([...pane.files].filter(([file]) => file.includes('.spool/')), [])
  }
})

test("a fallback Monitor survives a poll whose listing of its repository failed", async () => {
  const calls = []
  const now = Date.now()
  const pane = await paneHarness(new Map(), undefined, "session", { ppid: "4242", push: true, watch: false, now,
    preset: [["/tmp/codex-channel/4242.confirmed.json", { sessionId: "session", until: now + 60000 }]],
    toolCall: async request => { calls.push(request.tool); return { result: { taskId: "fallback-monitor" } } },
    replay: () => JSON.stringify({ type: "end", nextCursor: "c0", committedSeq: "0" }) })
  pane.listing[0].historyAvailable = true
  pane.listing[0].directorPush = false
  await pane.tick()
  assert.equal(calls.filter(tool => tool === 'Monitor').length, 1)
  pane.list(new Error("listing timed out"))
  await pane.tick()
  pane.list(true)
  await pane.tick()
  assert.deepEqual(calls, ['Monitor'], "kept through the failed listing, not stopped and rearmed")
})

test("a failed channel PID lookup is retried and the confirmed channel retires the Monitor", async () => {
  const calls = [];
  const now = Date.now();
  let failed = true;
  const pane = await paneHarness(new Map(), undefined, "session", { watch: false, now,
    preset: [["/tmp/codex-channel/4242.confirmed.json", { sessionId: "session", until: now + 60000 }]],
    ppidProbe: () => {
      if (failed) throw new Error("sh timed out");
      return { exitCode: 0, stdout: "4242\n", stderr: "" };
    },
    toolCall: async request => { calls.push(request.tool); return { result: { taskId: "fallback-monitor" } }; },
  });
  assert.deepEqual(calls, ["Monitor"]);
  failed = false;
  await pane.tick();
  assert.deepEqual(calls, ["Monitor", "TaskStop"]);
});

test("channel confirmation stops an ACP Monitor whose launch reply arrives after retirement", async () => {
  const calls = [];
  const launched = Promise.withResolvers();
  const now = Date.now();
  const pane = await paneHarness(new Map(), undefined, "session", { ppid: "4242", watch: false, now,
    toolCall: request => {
      calls.push(request);
      return request.tool === "Monitor" ? launched.promise : Promise.resolve({});
    } });
  assert.equal(calls.filter(request => request.tool === "Monitor").length, 1);
  pane.live.executor = { kind: "acp", label: "dsh" };
  pane.touch();
  pane.files.set("/tmp/codex-channel/4242.confirmed.json", { sessionId: "session", until: now + 60000 });
  await pane.tick();
  launched.resolve({ result: { taskId: "late-monitor" } });
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls.filter(request => request.tool === "TaskStop"), [{ tool: "TaskStop", task_id: "late-monitor" }]);
  await pane.tick();
  assert.equal(calls.filter(request => request.tool === "Monitor").length, 1, "the confirmed ACP repository does not rearm its Monitor");
});

test("a reloaded pane stops only its exact orphaned Monitor commands after channel confirmation", async () => {
  for (const confirmed of [false, true]) {
    const calls = [];
    const probes = [];
    const stopped = [];
    const now = Date.now();
    const stored = new Map([["codex:tasks:session:ownedMonitors", ["orphan", "hold"]]]);
    const base = "/home/test/.claude/plugins/data/codex/state/main";
    const command = "bash /home/test/.claude/skills/code-director/scripts/dispatch.sh events --cwd /work --session session";
    const processes = new Map([["orphan", command], ["unrecorded", command],
      ["hold", "Codex jobs running"],
      ["fallback", command.replace("--cwd /work", "--cwd /fallback")],
      ["other", command.replace("--session session", "--session other")],
      ["extra", `${command} --extra`], ["similar", command.replace("dispatch.sh", "dispatchXsh")]]);
    const pane = await paneHarness(stored, undefined, "session", { ppid: "4242", now, dirs: ["/fallback"], watch: false,
      preset: [...confirmed ? [["/tmp/codex-channel/4242.confirmed.json", { sessionId: "session", until: now + 60000 }]] : [],
        [`${base}/jobs/job-b.json`, { id: "job-b", sessionId: "session", workspaceRoot: "/fallback", status: "running" }]],
      fsList: directory => directory.endsWith("plugins/data") ? [{ kind: "dir", name: "codex" }]
        : directory.endsWith("/state") ? [{ kind: "dir", name: "main" }]
        : directory.endsWith("/jobs") ? ["job-a.json", "job-b.json"].map(name => ({ kind: "file", name, mtimeMs: now })) : [],
      listThreads: (cwd, threads) => cwd === "/work" ? threads : [{ id: "record-b", recordId: "record-b", jobId: "job-b",
        status: "running", live: true, directorPush: false, sessionIds: ["session"], viewPath: "/view-b", historyAvailable: false }],
      stopProcess: async args => {
        probes.push(args);
        const pattern = new RegExp(args[4]);
        for (const [id, command] of processes) if (pattern.test(`/bin/zsh -c eval '${command}' < /dev/null && pwd -P >| /tmp/cwd`)) {
          stopped.push(id);
          processes.delete(id);
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      toolCall: async request => { calls.push(request); return { result: { taskId: "fallback" } }; } });
    await pane.turn();
    await new Promise(resolve => setImmediate(resolve));
    await pane.turn();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls.filter(request => request.tool === "Monitor").length, confirmed ? 1 : 2, "roots needing fallback keep their Monitors");
    assert.equal(probes.length, confirmed ? 2 : 0, "one process call per eligible root per completed turn");
    assert.deepEqual(stopped, confirmed ? ["orphan", "unrecorded"] : []);
  }
});

test("Monitors require a live job record with and without a confirmed channel", async () => {
  for (const confirmed of [true, false]) for (const [status, live] of [["running", false], ["completed", false],
    ["queued", true], ["running", true]]) {
    const calls = [];
    const now = Date.now();
    const pane = await paneHarness(new Map(), undefined, "session", { ppid: "4242", push: true, watch: false, now,
      preset: [["/tmp/codex-channel/4242.confirmed.json", { sessionId: "session", until: now + 60000 }]],
      toolCall: async request => { calls.push(request.tool); return { result: { taskId: "fallback-monitor" } } } });
    if (!confirmed) pane.files.delete("/tmp/codex-channel/4242.confirmed.json");
    pane.list([{ ...pane.listing[0], status, live, activeRoundId: "stale-round", directorPush: false }]);
    await pane.tick();
    assert.equal(calls.filter(tool => tool === "Monitor").length, live ? 1 : 0, `${confirmed}/${status}/${live}`);
  }
});

test("a queued Monitor frame dropped after retirement stays pending for channel ingress recovery", async (t) => {
  isolateTestEnvironment(t);
  const cwd = makeTempDir();
  const stateDir = resolveStateDir(cwd);
  const job = { id: "job-a", workspaceRoot: cwd, sessionId: "session", status: "running", pid: process.pid };
  const publisher = new DirectorPublisher();
  const payload = { id: "queued-note", message: "queued before confirmation" };
  const event = directorEvent(job, "director.notified", payload, stateDir);
  publisher.publish(job, event.type, payload, stateDir);
  const abort = new AbortController();
  const lines = [];
  let polls = 0;
  await streamJobEvents(cwd, { session: job.sessionId, threadRecords: false, signal: abort.signal, pollMs: 1 }, {
    directorStateDir: stateDir, status: async () => ({ unavailable: "broker exited" }),
    snapshot: () => { if (polls++) abort.abort(); return { running: [job], recent: [] }; },
    writeLine: async line => { lines.push(line); },
  });
  assert.equal(lines.length, 1);
  assert.equal(wasDelivered(event), false, "printing a Monitor line cannot commit ingress acceptance");
  const pane = await paneHarness(new Map([["codex:tasks:session:retiredMonitors", ["retired"]]]));
  const ingress = through(directorChannel());
  const engine = { plugin: { root: "/plugin" }, session: { id: async () => job.sessionId }, process: { run: ingressRun } };
  const notification = { origin: { kind: "task-notification" },
    text: `<task-notification><task-id>retired</task-id><event>${lines[0]}</event></task-notification>` };
  const rejected = await ingress(engine, notification, e => pane.prompt(e, async () => assert.fail("retired Monitor reached director")));
  assert.ok(rejected.drop);
  assert.equal(wasDelivered(event), false);
  assert.ok(fs.existsSync(eventPaths(event).item));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cxd-pane-"));
  let accepted = 0;
  const channel = new DirectorChannel({ root: deliveryRoot(stateDir), dir, send: async message => {
    const attributes = Object.entries(message.params.meta).map(([key, value]) => `${key}="${value}"`).join(" ");
    await ingress(engine, { origin: { kind: "channel", server: "plugin:codex:director" },
      text: `<channel ${attributes}>${message.params.content}</channel>` }, async () => { accepted++; return {}; });
  } });
  t.after(async () => { await channel.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  await channel.start(job.sessionId);
  await channel.handle({ action: "confirm", sessionId: job.sessionId, instance: channel.instance, nonce: channel.nonce });
  assert.equal(accepted, 1);
  assert.equal(wasDelivered(event), true);
  assert.ok((await ingress(engine, notification, async () => assert.fail("already accepted Monitor replay"))).drop);
});

test("a rebuilt cursor announces a historical question only while its live view still has that request pending", async () => {
  for (const pending of [true, false]) {
    const pane = await paneHarness(new Map(), undefined, "session", { replay: () => [
      { type: "question.opened", seq: "1", payload: { requestId: "q1" }, text: "request=q1 ids=source: Which source?" },
      { type: "end", nextCursor: "c1", committedSeq: "1" },
    ].map(JSON.stringify).join("\n") })
    pane.listing[0].historyAvailable = true
    if (pending) {
      pane.live.pendingQuestion = { requestId: "q1", text: "Which source?", openedAt: "", expiresAt: null }
      pane.touch()
      pane.viewTick()
    }
    await pane.tick()
    assert.equal(pane.toasts.filter(text => text.includes('question.opened')).length, pending ? 1 : 0)
  }
})

test("a channel goal hold stops after the last job ends by status or reconciliation on either delivery route", async () => {
  for (const directorPush of [true, false]) for (const source of ["status", "reconciliation"]) {
    const calls = [];
    const now = Date.now();
    const pane = await paneHarness(new Map(), undefined, "session", { ppid: "4242", push: true, now,
      preset: [["/tmp/codex-channel/4242.confirmed.json", { sessionId: "session", until: now + 60000 }]],
      toolCall: async request => { calls.push(request); return { result: { taskId: "hold-1" } }; },
      replay: () => JSON.stringify({ type: "end", nextCursor: "c0", committedSeq: "0" }),
    });
    const first = { ...pane.listing[0], historyAvailable: true, directorPush };
    const second = { ...first, id: "record-b", recordId: "record-b", jobId: "job-b", activeRoundId: "job-b", latestRoundId: "job-b",
      viewPath: pane.viewPath.replace("record-a", "record-b") };
    const secondJob = pane.jobPath.replace("job-a", "job-b");
    pane.files.set(secondJob, { id: "job-b", sessionId: "session", workspaceRoot: "/work", status: "running" });
    pane.files.set(second.viewPath, { ...pane.live, recordId: "record-b", jobId: "job-b", activeRoundId: "job-b", latestRoundId: "job-b" });
    pane.list([first, second]);
    await pane.tick();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(calls.filter(isHold), [], "no goal, no hold");
    await pane.goal("all jobs merged", "Goal set: all jobs merged");
    await pane.tick();
    await new Promise(resolve => setImmediate(resolve));
    const holds = calls.filter(isHold);
    assert.equal(holds.length, 1);
    assert.match(holds[0].command, /^: Codex jobs running, \/goal waits.*do sleep 1; done; : session$/);
    await pane.tick();
    assert.equal(calls.filter(isHold).length, 1, "one hold for both live jobs");
    pane.list([{ ...first, status: "completed" }, second]);
    await pane.tick();
    assert.equal(calls.filter(request => request.tool === "TaskStop").length, 0, "the other job still keeps the goal waiting");
    if (source === "status") pane.list([{ ...first, status: "completed" }, { ...second, status: "completed" }]);
    else {
      pane.files.set(secondJob, { ...pane.files.get(secondJob), status: "completed", completedAt: new Date(now).toISOString() });
      pane.touch();
      pane.viewTick();
    }
    await pane.tick();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(calls.filter(request => request.tool === "TaskStop"), [{ tool: "TaskStop", task_id: "hold-1" }]);
    assert.equal(pane.toasts.filter(text => text.includes('job.completed')).length, directorPush ? 0 : 2,
      "a broker ending releases the hold without requiring a pane ending line");
    const dropped = await pane.prompt({ origin: { kind: "task-notification" },
      text: "<task-notification><task-id>hold-1</task-id><status>killed</status></task-notification>" }, async () => assert.fail("hold stop reached the director"));
    assert.ok(dropped.drop);
  }
});

test("an unbound running continuation holds /goal until its own ending", async (t) => {
  isolateTestEnvironment(t);
  for (const [first, status] of [["job-a", "failed"], ["resume", "completed"]]) {
    const calls = [];
    const now = Date.now();
    const pane = await paneHarness(new Map(), undefined, "session", { ppid: "4242", push: true, now,
      preset: [["/tmp/codex-channel/4242.confirmed.json", { sessionId: "session", until: now + 60000 }]],
      toolCall: async request => { calls.push(request); return { result: { taskId: "hold-1" } }; },
      replay: () => JSON.stringify({ type: "job.failed", seq: "1", text: "resume failed" }),
    });
    const endedAt = new Date(now).toISOString();
    Object.assign(pane.live, { activeRoundId: null, status, endedAt });
    const cwd = makeTempDir(), stateDir = resolveStateDir(cwd);
    const write = (file, value) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(value));
    };
    const recordId = pane.live.recordId;
    write(path.join(stateDir, "thread-records", recordId, "manifest.json"), {});
    write(path.join(stateDir, "thread-records", recordId, "live-view.json"), pane.live);
    write(path.join(stateDir, "job-index/job-a.json"), { schemaVersion: 1, jobId: "job-a", roundId: "job-a", recordId });
    const previous = { id: "job-a", workspaceRoot: cwd, status, completedAt: endedAt };
    const resume = { id: "resume", workspaceRoot: cwd, recordId, status: "running", sessionId: "session", pid: process.pid };
    // The state index is read before the files. Exercise both merge orders.
    upsertJob(cwd, first === previous.id ? previous : resume);
    for (const job of [previous, resume]) writeJobFile(cwd, job.id, job);
    const [{ thread }] = await observationThreads(stateDir);
    pane.files.set(pane.jobPath, { ...pane.files.get(pane.jobPath), status, completedAt: endedAt });
    pane.list([{ ...thread, viewPath: pane.viewPath }]);
    pane.touch();
    await pane.tick();
    await pane.goal("ship", "Goal set: ship");
    await pane.turn();
    await pane.tick();
    assert.equal(calls.filter(isHold).length, 1, first);
    assert.equal(thread.jobId, "resume");
    assert.equal(pane.stored.get("codex:tasks:session").resume.terminal, undefined);
    pane.list([{ ...thread, viewPath: pane.viewPath, historyAvailable: true }]);
    await pane.tick();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(calls.filter(call => call.tool === "TaskStop"), [{ tool: "TaskStop", task_id: "hold-1" }]);
  }
});

test("a stale running index does not hold /goal, and a goal turn ended with no job live keeps the goal", async () => {
  const calls = [];
  const now = Date.now();
  const pane = await paneHarness(new Map(), undefined, "session", { ppid: "4242", push: true, now,
    preset: [["/tmp/codex-channel/4242.confirmed.json", { sessionId: "session", until: now + 60000 }]],
    toolCall: async request => { calls.push(request); return { result: { taskId: "hold-1" } }; },
    replay: () => JSON.stringify({ type: "end", nextCursor: "c0", committedSeq: "0" }),
  });
  pane.list([{ ...pane.listing[0], historyAvailable: true, directorPush: true, live: false }]);
  await pane.goal("all jobs merged", "Goal set: all jobs merged");
  await pane.tick();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls.filter(isHold), []);
  // Other background work put the goal's check off; it is still on.
  await pane.turn();
  pane.list([{ ...pane.listing[0], historyAvailable: true, directorPush: true, live: true }]);
  await pane.tick();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.filter(isHold).length, 1);
});

test("reload with a missing hold record adopts the shell and releases it without its pending Monitor reply", async (t) => {
  const tmpdir = makeTempDir("codex-goal'hold-");
  const sessionId = `goal-hold-${process.pid}`;
  const key = `codex:tasks:${sessionId}`;
  const now = Date.now();
  const calls = [];
  const shells = [];
  const stored = new Map([[`${key}:goal`, true]]);
  let unloaded = false;
  const launch = (command) => {
    const child = spawn("/bin/sh", ["-c", command], { detached: true, stdio: "ignore" });
    const exited = once(child, "exit");
    shells.push(child);
    return { child, exited };
  };
  t.after(() => {
    for (const child of shells) if (child.exitCode === null) {
      try { process.kill(-child.pid, "SIGKILL"); } catch {}
    }
  });
  const options = { ppid: String(process.pid), tmpdir, push: true, now,
    preset: [[`${tmpdir}/codex-channel/${process.pid}.confirmed.json`, { sessionId, until: now + 60000 }]],
    pgrep: async args => {
      const found = spawnSync("pgrep", args.slice(1), { encoding: "utf8" });
      return { exitCode: found.status, stdout: found.stdout, stderr: found.stderr };
    },
    fileWrite: async (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); },
    toolCall: async request => {
      calls.push(request);
      if (isHold(request)) {
        launch(request.command);
        // Unload loses this reply, so neither pane ever receives the taskId.
        return new Promise(() => {});
      }
      return { result: {} };
    },
  };
  await paneHarness(stored, undefined, sessionId, { ...options, unloaded: () => unloaded,
    toolCall: async request => {
      const reply = options.toolCall(request);
      // The engine unload cancels the old environment's queued store flush.
      unloaded = true;
      return reply;
    },
  });
  await waitFor(() => shells.length === 1 && spawnSync("pgrep", ["-P", String(process.pid), "-f", `: ${sessionId}`]).status === 0,
    "the test hold shell", 5000);
  const restored = await paneHarness(stored, undefined, sessionId, options);
  await restored.tick();
  assert.equal(calls.filter(isHold).length, 1, "the claim survives unload before the Monitor replies");
  const reloaded = await paneHarness(stored, undefined, sessionId, { ...options,
    storeRead: async key => { if (key.endsWith(":hold")) throw new Error("hold record unavailable"); },
  });
  await reloaded.tick();
  assert.equal(calls.filter(isHold).length, 1, "a missing record still probes before arming");
  // A second launch already sent before unload must also leave just one waiter.
  const duplicate = launch(calls[0].command);
  assert.deepEqual(await within(duplicate.exited, 5000, "duplicate hold exit"), [0, null]);
  assert.equal(shells[0].exitCode, null);
  reloaded.list([{ ...reloaded.listing[0], status: "completed" }]);
  await reloaded.tick();
  assert.deepEqual(await within(once(shells[0], "exit"), 5000, "untracked hold exit"), [0, null]);
  assert.equal(calls.filter(request => request.tool === "TaskStop").length, 0, "the marker stops the shell without a taskId");
});

test("fork session binding survives a pending parent store flush", async () => {
  const stored = new Map();
  const key = "codex:tasks:forked";
  const reading = Promise.withResolvers();
  const release = Promise.withResolvers();
  const pane = await paneHarness(stored, undefined, "parent", { storeRead: async name => {
    if (name === key) { reading.resolve(); await release.promise; }
  } });
  const owner = stored.get("codex:tasks:parent:instance");
  await pane.close();
  pane.session("forked");
  pane.live.label = "Fork task";
  pane.touch();
  const binding = pane.command("refresh");
  await within(reading.promise, 1000, "fork binding's first store read");
  try {
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(pane.timers.size, 3, "the pending flush must not retire the pane during binding");
    assert.equal(stored.has(`${key}:instance`), false, "the new session has not been claimed yet");
  } finally {
    release.resolve();
    await binding;
  }
  await waitFor(() => stored.get(`${key}:instance`) === owner, "fork session ownership", 1000);
  await pane.tick();
  assert.match(await pane.render(), /Fork task/);
  assert.equal(stored.get("codex:tasks:parent:dismissed"), true, "the deferred parent write is retained");
  stored.set(`${key}:monitors`, { stale: true });
  await pane.end();
  await waitFor(() => Object.keys(stored.get(`${key}:monitors`) ?? {}).length === 0, "session-end monitor cleanup", 1000);
});

test("a replaced pane stays retired until a new tasks command restores its polling", async () => {
  const now = Date.now();
  const key = "codex:tasks:session";
  const stored = new Map([[`${key}:goal`, true]]);
  const calls = [];
  const markers = [];
  const options = { ppid: "4242", push: true, now,
    preset: [["/tmp/codex-channel/4242.confirmed.json", { sessionId: "session", until: now + 60000 }]],
    fileWrite: async (file, text) => { if (file.endsWith(".goal-hold")) markers.push(text); },
    toolCall: async request => { calls.push(request); return { result: { taskId: "hold-1" } }; },
  };
  const old = await paneHarness(stored, undefined, "session", options);
  await old.tick();
  const retiredTimers = [...old.timers.values()];
  const reading = old.holdThreadsRead();
  old.list([{ ...old.listing[0], status: "completed" }]);
  const pending = old.tick();
  await within(reading.reading, 1000, "the retired pane poll");
  const commandReading = Promise.withResolvers();
  const commandRelease = Promise.withResolvers();
  options.sessionRead = () => { options.sessionRead = undefined; commandReading.resolve(); return commandRelease.promise; };
  const pendingCommand = old.command("refresh");
  await within(commandReading.promise, 1000, "the in-flight tasks command");
  const current = await paneHarness(stored, undefined, "session", options);
  await current.tick();
  const hold = structuredClone(stored.get(`${key}:hold`));
  reading.release();
  await pending;
  await old.tick();
  assert.deepEqual(markers, ["true"], "a retired poll cannot withdraw the current shell's marker");
  assert.deepEqual(stored.get(`${key}:hold`), hold);
  assert.equal(stored.get(`${key}:goal`), true);
  const observed = old.observed.length;
  old.list(true);
  old.advance(20000);
  await old.tick();
  assert.equal(old.observed.length, observed, "the old instance stops polling after replacement");
  const owner = stored.get(`${key}:instance`);
  commandRelease.resolve();
  await pendingCommand;
  await Promise.all(retiredTimers.map(timer => timer()));
  assert.equal(stored.get(`${key}:instance`), owner, "in-flight commands and retired callbacks do not reclaim ownership");
  assert.equal(old.timers.size, 0);
  await old.command("refresh");
  await waitFor(() => old.observed.length > observed, "polling after the new tasks command", 1000);
  assert.match(await old.render(), /Alpha task/, "a new command restores this session's rows");
  assert.notEqual(stored.get(`${key}:instance`), owner);
  assert.deepEqual([...old.timers.keys()].sort((a, b) => a - b), [500, 1000, 2000], "bootstrap restores each timer once");
  const resumed = old.observed.length;
  await old.tick();
  assert.ok(old.observed.length > resumed, "polling continues after the command");
  assert.equal(calls.filter(isHold).length, 1);
  assert.equal(calls.filter(request => request.tool === "TaskStop").length, 0);
});

test("reload finds the existing session goal hold and stops it without starting a second shell", async () => {
  const now = Date.now();
  const calls = [];
  const probes = [];
  const stored = new Map([["codex:tasks:session:goal", true],
    ["codex:tasks:session:hold", { armedAt: now - 60000, taskId: "saved-hold" }]]);
  const pane = await paneHarness(stored, undefined, "session", { ppid: "4242", push: true, now,
    preset: [["/tmp/codex-channel/4242.confirmed.json", { sessionId: "session", until: now + 60000 }]],
    pgrep: async args => { probes.push(args[2]); return { exitCode: 0, stdout: "123", stderr: "" }; },
    toolCall: async request => { calls.push(request); return { result: {} }; },
    replay: () => assert.fail("a push-capable job does not need pane replay"),
  });
  await pane.tick();
  assert.ok(probes.some(pattern => pattern.includes('the codex plugin stops this when they end') && pattern.endsWith(': session')));
  assert.equal(calls.filter(isHold).length, 0);
  pane.list([{ ...pane.listing[0], status: "queued" }]);
  Object.assign(pane.live, { status: "completed", activeRoundId: null, endedAt: new Date(now).toISOString() });
  pane.touch();
  pane.viewTick();
  await pane.tick();
  assert.equal(calls.filter(request => request.tool === "TaskStop").length, 0, "a queued round can still display its predecessor");
  pane.list([{ ...pane.listing[0], status: "completed" }]);
  await pane.tick();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls.filter(request => request.tool === "TaskStop"), [{ tool: "TaskStop", task_id: "saved-hold" }]);
  const dropped = await pane.prompt({ origin: { kind: "task-notification" },
    text: "<task-notification><task-id>saved-hold</task-id><status>killed</status></task-notification>" }, async () => assert.fail("hold stop reached the director"));
  assert.ok(dropped.drop);
});

test("a goal cleared drops the hold, and a turn's end leaves it", async () => {
  const calls = [];
  const now = Date.now();
  const pane = await paneHarness(new Map(), undefined, "session", { ppid: "4242", push: true, now,
    preset: [["/tmp/codex-channel/4242.confirmed.json", { sessionId: "session", until: now + 60000 }]],
    // A resumed session takes its goal from the transcript.
    messages: [{ role: "user", text: "<command-name>/goal</command-name>\n<command-args>ship it</command-args>" }],
    toolCall: async (request) => { calls.push(request); return { result: { taskId: `hold-${calls.length}` } }; },
    replay: () => JSON.stringify({ type: "end", nextCursor: "c1", committedSeq: "1" }) });
  await pane.tick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.filter(isHold).length, 1);
  await pane.turn();
  await pane.goal("clear", "Goal cleared: ship it");
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls.filter((request) => request.tool === "TaskStop"), [{ tool: "TaskStop", task_id: "hold-1" }]);
  await pane.goal("ship it again", "Goal set: ship it again");
  pane.advance(20000);
  await pane.tick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.filter(isHold).length, 2);
  await pane.turn("aborted");
  await pane.tick();
  assert.equal(calls.filter((request) => request.tool === "TaskStop").length, 1, "an interrupt leaves the goal on");
});

test("goal commands and transcripts read as set or cleared", () => {
  assert.equal(goalCommand("x", "Goal set: x"), true);
  assert.equal(goalCommand("", "No goal set"), false);
  assert.equal(goalCommand("", "Goal: x · 3 turns"), undefined);
  assert.equal(goalCommand("OFF"), false);
  assert.equal(goalFromMessages([{ role: "user", text: "<command-name>/goal</command-name><command-args>a</command-args>" },
    { role: "user", text: "<command-name>/goal</command-name><command-args>clear</command-args>" }]), false);
  assert.equal(goalFromMessages([{ role: "assistant", text: "hi" }]), undefined);
});

test("without the channel no hold is armed", async () => {
  const calls = [];
  const pane = await paneHarness(new Map(), undefined, "session", { ppid: "4242",
    toolCall: async (request) => { calls.push(request); return { result: { taskId: "m1" } }; },
    replay: () => JSON.stringify({ type: "end", nextCursor: "c0", committedSeq: "0" }) });
  await pane.goal("all jobs merged", "Goal set: all jobs merged");
  await pane.tick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls.filter(isHold), []);
});

test("a question committed before its view is written is still pushed, and an answered one is not", async () => {
  let pages = [[], [{ type: "question.opened", seq: "2", payload: { requestId: "q1" }, text: "request=q1 ids=source: Which source?" }],
    [{ type: "question.opened", seq: "3", payload: { requestId: "q2" }, text: "request=q2: Old?" },
      { type: "question.resolved", seq: "4", payload: { requestId: "q2" } }]];
  const pane = await paneHarness(new Map(), undefined, "session", { replay: () => {
    const events = pages.shift() ?? [];
    return [...events, { type: "end", nextCursor: `c${events.at(-1)?.seq ?? "1"}`, committedSeq: events.at(-1)?.seq ?? "1" }]
      .map((row) => JSON.stringify(row)).join("\n");
  } });
  pane.listing[0].historyAvailable = true;
  // The view still has no pending question.
  await pane.tick();
  await pane.tick();
  await pane.tick();
  assert.deepEqual(pane.toasts.filter((text) => /question\.opened/.test(text)),
    ["Alpha task · question.opened: request=q1 ids=source: Which source?"]);
});

test("while a probe is on its way the pane arms no Monitor, and arms one once the hold is over", async () => {
  const calls = [];
  const now = Date.now();
  const pane = await paneHarness(new Map(), undefined, "session", { ppid: "4242", watch: false, now,
    preset: [["/tmp/codex-channel/4242.probing.json", { at: now, until: now + 15000 }]],
    toolCall: async (request) => { calls.push(request.tool); return { result: { taskId: "m1" } }; },
    replay: () => JSON.stringify({ type: "end", nextCursor: "c0", committedSeq: "0" }) });
  await pane.tick();
  assert.deepEqual(calls.filter((tool) => tool === "Monitor"), []);
  pane.advance(20000);
  await pane.tick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls.filter((tool) => tool === "Monitor"), ["Monitor"]);
});

test("branch stops inherited pane monitors and watches only its own dispatches", async () => {
  const hooks = new Map();
  const timers = [];
  const observed = [];
  const monitors = [];
  const opened = [];
  const stored = new Map();
  const now = 1_000_000;
  let sessionId = "session-a";
  let startedAt = now - 3_600_000;
  const usageStarts = [];
  let jobs = ["a.json"];
  const job = (id) => JSON.stringify({ sessionId: `session-${id}`, workspaceRoot: `/work/${id}` });
  const live = (id) => JSON.stringify({
    schemaVersion: 1, recordId: `job-${id}`, jobId: `job-${id}`, label: `job ${id}`,
    status: "running", startedAt: new Date(now).toISOString(), endedAt: null,
    activeRoundId: `job-${id}`, latestRoundId: `job-${id}`, rounds: [], tail: [],
  });
  const engine = {
    plugin: { name: "codex", root: "/plugin" },
    session: { surfaces: async () => ["terminal"], cwd: async () => "/work/main", id: async () => sessionId, usage: async () => { usageStarts.push(startedAt); return { startedAt }; } },
    env: { get: async () => "/home/test" },
    clock: { now: async () => now, sleep: clockSleep, every: (ms, fn) => timers.push([ms, fn]), after: (_ms, fn) => setImmediate(fn) },
    store: { get: async (key) => stored.get(key), set: async (key, value) => { stored.set(key, value); } },
    fs: {
      exists: async (path) => path === "/plugin/scripts/codex-companion.mjs" || path === "/home/test/.claude/skills/code-director/scripts/dispatch.sh",
      list: async (path) => path === "/home/test/.claude/plugins/data" ? [{ kind: "dir", name: "codex" }]
        : path === "/home/test/.claude/plugins/data/codex/state" ? [{ kind: "dir", name: "main" }]
        : path.endsWith("/jobs") ? jobs.map((name) => ({ name, kind: "file", mtimeMs: name === "a.json" ? now - 1_800_000 : now, isLink: false })) : [],
      stat: async () => ({ mtimeMs: now }),
      read: async (path) => path.endsWith(".json") ? job(path.endsWith("a.json") ? "a" : "b")
        : live(path.endsWith("/a") ? "a" : "b"),
    },
    process: { run: async (args, options) => {
      if (args[0] === "bash") return { exitCode: 0, stdout: "/companion.mjs\n", stderr: "" };
      if (args[0] === "pgrep" && options.pgrep) return options.pgrep(args)
      if (args[0] === "pgrep") return { exitCode: 1, stdout: "", stderr: "" };
      observed.push({ cwd: options.cwd, sessionId: options.env.CODEX_COMPANION_SESSION_ID });
      const id = options.cwd.slice(-1);
      return { exitCode: 0, stdout: JSON.stringify({ threads: options.cwd === `/work/${id}` && options.env.CODEX_COMPANION_SESSION_ID === `session-${id}`
        ? [{ id: `job-${id}`, recordId: `job-${id}`, jobId: `job-${id}`, label: `job ${id}`,
          status: "running", live: true, sessionIds: [`session-${id}`], viewPath: `/view/${id}`, historyAvailable: false }] : [] }), stderr: "" };
    } },
    tool: { call: async (request) => {
      monitors.push(request);
      return request.tool === "Monitor" ? { result: { taskId: `monitor-${sessionId}` } } : {};
    } },
    ui: { panes: async () => [], open: async (request) => { opened.push(request); return { isPlaced: true }; }, invalidate: () => {}, log: () => {}, toast: () => {} },
  };
  const on = (event, options, callback) => hooks.set(event, callback ?? options);
  const until = async (predicate) => {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (predicate()) return;
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.fail("task pane poll did not finish");
  };
  registerTaskPane(on);
  await hooks.get("session.start")(engine, { isInteractive: true }, async () => {});
  await until(() => stored.has("codex:tasks:session-a"));
  assert.ok(monitors.some((request) => request.command?.includes("--session session-a")));
  await until(() => stored.get("codex:tasks:session-a:ownedMonitors")?.includes("monitor-session-a"));
  const ended = await hooks.get("prompt.submit")(engine, {
    origin: { kind: "task-notification" },
    text: '<task-notification><task-id>monitor-session-a</task-id><status>completed</status><summary>Monitor "Codex job events in a" stream ended</summary></task-notification>',
  }, async () => assert.fail("the pane's own idle exit reached the director"));
  assert.ok(ended.drop);

  assert.ok(hooks.has("session.end"), "resume must detach this process's watches");
  await hooks.get("session.end")(engine, { reason: "resume", sessionId }, async () => {});
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(monitors.filter((request) => request.tool === "TaskStop"),
    [{ tool: "TaskStop", task_id: "monitor-session-a" }]);
  sessionId = "session-b";
  startedAt = now;
  const stale = await hooks.get("prompt.submit")(engine, {
    origin: { kind: "task-notification" },
    text: '<task-notification><task-id>monitor-session-a</task-id><event>QUESTION job=job-a</event></task-notification>',
  }, async () => assert.fail("inherited Monitor event reached the branch"));
  assert.ok(stale.drop);
  assert.equal(monitors.filter((request) => request.tool === "Monitor").length, 1);
  assert.match((await hooks.get("command.run")(engine, { command: "tasks", args: "" }, async () => {})).text,
    /nothing dispatched/);
  jobs = ["a.json", "b.json"];
  observed.length = 0;
  await hooks.get("tool.call")(engine, { command: "bash dispatch.sh" }, async () => {});
  await until(() => monitors.some((request) => request.command?.includes("events --cwd /work/b --session session-b")));

  assert.equal(timers.length, 3);
  assert.deepEqual(usageStarts, [now - 3_600_000, now]);
  assert.equal(stored.has("codex:tasks:session-b:since"), false);
  assert.ok(observed.some((call) => call.cwd === "/work/b" && call.sessionId === "session-b"));
  assert.equal(observed.some((call) => call.cwd === "/work/a"), false);
  assert.ok(monitors.some((request) => request.command?.includes("events --cwd /work/b --session session-b")));
  assert.match((await hooks.get("command.run")(engine, { command: "tasks", args: "a" }, async () => {})).text,
    /No task matches/);
  assert.equal(opened.at(-1)?.id, "codex_tasks");
});

test("a push line survives an event with no body of its own", () => {
  // question.opened and job.* arrive with text null: the regression that dropped
  // them cost every structured question its push.
  const cases = [
    [{ type: "question.opened" }, view, "job · question.opened: 是否允许修改测试文件？"],
    [{ type: "job.completed" }, view, "job · job.completed: 四条都修好了"],
    [{ type: "director.notified", text: "读完了协议定义" }, view, "job · director.notified: 读完了协议定义"],
    // Nothing to quote, but the ending itself is still the news.
    [{ type: "job.failed" }, { pendingQuestion: null, lastMessage: null }, "job · job.failed"],
    // Replayed from before this session's cursor floor, already answered.
    [{ type: "question.opened" }, { pendingQuestion: null, lastMessage: null }, null],
    // Committed before the view caught up: its own text carries it.
    [{ type: "question.opened", text: "request=q1 ids=source: Which source?" }, { pendingQuestion: null, lastMessage: null },
      "job · question.opened: request=q1 ids=source: Which source?"],
  ];
  for (const [event, data, expected] of cases) {
    assert.equal(pushLine("job", event, data), expected, event.type);
  }
});

test("a restored pane drops its monitor's expiry after all jobs are gone", async () => {
  const stored = new Map([["codex:tasks:session:ownedMonitors", ["monitor-1"]]]);
  const pane = await paneHarness(stored, undefined, "session", { fsList: () => [] });
  pane.list([]);
  await pane.tick();
  const text = '<task-notification><task-id>monitor-1</task-id><summary>Monitor event: "Codex job events in work"</summary><event>[Monitor expired after 30m with 1 event delivered. Re-arm it if you still need the watch.]</event></task-notification>';
  const result = await pane.prompt({ origin: { kind: "task-notification" }, text }, async () => ({ forwarded: true }));
  assert.ok(result.drop, "expiry after the last job was handled must not wake the director");
});

test("only expiry notices for monitors owned by the task pane are dropped", () => {
  const notice = (taskId, event) => `<task-notification>
<task-id>${taskId}</task-id>
<summary>Monitor event: "Codex job events in alpha"</summary>
<event>${event}</event>
</task-notification>`;
  const owned = new Set(["monitor-1"]);
  const expiry = "[Monitor expired after 30m with 1 event delivered. Re-arm it if you still need the watch.]";
  const cases = [
    [notice("monitor-1", expiry), true],
    [notice("monitor-1", "[Monitor expired after 30m with no events delivered. Re-arm it if you still need the watch — and widen the filter if silence was unexpected.]"), true],
    [notice("monitor-1", "[Monitor timed out — re-arm if needed.]"), true],
    [notice("monitor-2", expiry), false],
    [notice("", expiry), false],
    [notice("monitor-1", "[Monitor stopped]"), false],
    ...["DONE", "FAILED", "QUESTION", "NOTIFIED", "QUESTION_PENDING"].map(type =>
      [notice("monitor-1", `${type} job=job-1`), false]),
    [notice("monitor-1", `${expiry}\nDONE job=job-1`), false],
  ];
  for (const [text, expected] of cases) {
    assert.equal(shouldDropMonitorExpiry(text, owned), expected, text);
  }
});

test("only idle exits of monitors the task pane armed are dropped", () => {
  const owned = new Set(["monitor-1"]);
  const end = (taskId, status, summary, body = "") => `<task-notification>
<task-id>${taskId}</task-id>
<status>${status}</status>
<summary>${summary}</summary>
${body ? `<event>${body}</event>` : ""}
</task-notification>`;
  const event = (taskId, line) => `<task-notification>
<task-id>${taskId}</task-id>
<summary>Monitor event: "Codex job events in alpha"</summary>
<event>${line}</event>
</task-notification>`;
  const cases = [
    [end("monitor-1", "completed", 'Monitor "Codex job events in alpha" stream ended'), true],
    [end("monitor-1", "completed", 'Monitor "Codex job events in alpha" ended without producing output (exit 0)'), true],
    [event("monitor-1", "IDLE_EXIT no active job for 60m; re-arm the monitor before the next dispatch"), true],
    [end("monitor-1", "failed", 'Monitor "Codex job events in alpha" script failed (exit 2)', "IDLE_EXIT no active job for 0m"), false],
    [end("monitor-1", "killed", 'Monitor "Codex job events in alpha" stopped'), false],
    [event("monitor-1", "DONE job=job-1 [alpha] finished"), false],
    [end("monitor-1", "completed", 'Monitor "Codex job events in alpha" stream ended', "DONE job=job-1 [alpha] finished\nIDLE_EXIT no active job for 0m"), false],
    [end("monitor-2", "completed", 'Monitor "Codex job events in alpha" stream ended'), false],
    [event("monitor-2", "IDLE_EXIT no active job for 60m; re-arm the monitor before the next dispatch"), false],
    ['<task-notification><summary>Monitor "Codex job events in alpha" stream ended</summary></task-notification>', false],
  ];
  for (const [text, expected] of cases) {
    assert.equal(shouldDropMonitorEnd(text, owned), expected, text);
  }
});

test("a thread is over when it has no active round, with legacy views unchanged", () => {
  const cases = [
    [{ status: "running", endedAt: null, activeRoundId: null }, true],
    [{ status: "completed", endedAt: "2026-09-20T05:55:26.873Z", activeRoundId: "task-next" }, false],
    [{ status: "running", endedAt: "2026-09-20T05:55:26.873Z" }, true],
    [{ status: "running", endedAt: null }, false],
    [{ status: "completed", endedAt: null }, true],
    [{ status: "waiting-for-answer", endedAt: null }, false],
  ];
  for (const [view, expected] of cases) assert.equal(isOver(view), expected, JSON.stringify(view));
});

test("task pane renders one thread row with both rounds in trace order", () => {
  const element = (type) => ({ children, ...props }) => ({ type, props, children: Array.isArray(children) ? children : [children ?? ""] });
  const ui = { Box: element("Box"), Text: element("Text"), Code: element("Code"), Markdown: element("Markdown"), Button: element("Button") };
  const data = {
    schemaVersion: 1, recordId: "task-old", jobId: "task-new", label: "newest", threadId: "thread-1",
    startedAt: "2026-09-21T01:00:00Z", endedAt: "2026-09-21T02:00:00Z", turnId: "turn-new",
    activeRoundId: null, latestRoundId: "task-new", status: "completed", executor: { kind: "codex", label: "Codex" },
    activeCommands: [], lastMessage: { kind: "assistant", text: "the answer", at: "2026-09-21T02:00:00Z" }, files: [], pendingQuestion: null, plan: null, subAgents: [], prompt: null,
    usage: { inputTokens: 3, outputTokens: 3, cachedInputTokens: 0, complete: true },
    history: { committedSeq: "4", continuity: "complete" },
    rounds: [
      { jobId: "task-old", sessionId: "session", label: "opening round", prompt: "round one brief", executorTurnIds: ["turn-old"], firstSeq: "1", lastSeq: "2",
        usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, complete: true }, result: null, status: "completed",
        startedAt: "2026-09-21T01:00:00Z", endedAt: "2026-09-21T01:30:00Z" },
      { jobId: "task-new", sessionId: "session", label: "newest", prompt: "round two brief", executorTurnIds: ["turn-new"], firstSeq: "3", lastSeq: "4",
        usage: { inputTokens: 2, outputTokens: 2, cachedInputTokens: 0, complete: true }, result: null, status: "completed",
        startedAt: "2026-09-21T01:30:00Z", endedAt: "2026-09-21T02:00:00Z" },
    ],
    tail: [
      { seq: "2", at: "2026-09-21T01:30:00Z", type: "director.notified", text: "first round trace" },
      { seq: "2", at: "2026-09-21T01:30:00Z", type: "job.completed", text: "Job completed" },
      { seq: "4", at: "2026-09-21T02:00:00Z", type: "director.notified", text: "second round trace" },
      { seq: "4", at: "2026-09-21T02:00:00Z", type: "message.delta", text: "the answer", from: "0" },
    ],
  };
  let selected;
  const tree = paneBody(ui, [data], 100, 20, Date.parse(data.endedAt), null, (id) => { selected = id; });
  const nodes = [];
  const visit = (value) => {
    if (typeof value === "string") return value;
    nodes.push(value);
    if (value.type === "Markdown") return value.props.text;
    return (value.children ?? []).map(visit).join("\n");
  };
  const text = visit(tree);
  assert.equal(tree.props.paddingLeft, 1);
  assert.equal(tree.props.paddingRight, 2);
  assert.ok(nodes.filter((node) => node !== tree && typeof node.props.width === "number").every((node) => node.props.width <= 97));
  const empty = paneBody(ui, [], 100, 20, Date.parse(data.endedAt), null, () => {});
  assert.equal(empty.props.paddingLeft, 1);
  assert.equal(empty.props.paddingRight, 2);
  assert.equal(nodes.filter((node) => node.type === "Button").length, 1);
  assert.equal(nodes.find((node) => node.type === "Button").props.key, "codex_tab_task-old");
  const button = nodes.find((node) => node.type === "Button");
  assert.equal(button.children[1].type, "Text");
  assert.match(button.children[1].children[0], /completed/);
  button.props.onPress();
  assert.equal(selected, "task-old");
  assert.equal(button.props.label, "1 newest · Codex");
  assert.ok(text.indexOf("first round trace") < text.indexOf("second round trace"), text);
  // Each round's brief opens that round, and the round boundary is the brief
  // rather than a terminal row that says what the heading already says.
  assert.ok(text.indexOf("round one brief") < text.indexOf("first round trace"), text);
  assert.ok(text.indexOf("first round trace") < text.indexOf("round two brief"), text);
  assert.ok(text.indexOf("round two brief") < text.indexOf("second round trace"), text);
  assert.equal(text.includes("Job completed"), false, text);
  // Each round closes with its own foot, between its last row and the next brief.
  const foot = "✻ completed · 30m0s";
  assert.ok(text.indexOf("first round trace") < text.indexOf(foot), text);
  assert.ok(text.indexOf(foot) < text.indexOf("round two brief"), text);
  // Dropping the terminal row makes the last message the row nothing follows,
  // which is what the "still writing" ellipsis used to key off.
  assert.equal(text.includes("\u2026"), false, text);
  // Tab keeps its place in the pane as a count of buttons, so the task rows
  // come first in the tree: folds coming and going must not move them.
  const withFold = { ...data, tail: [...data.tail, { seq: "5", at: data.endedAt, type: "command.completed", text: "$ ls", exitCode: 0 }] };
  const keys = [];
  const collect = (value) => {
    if (typeof value === "string") return;
    if (value.type === "Button") keys.push(value.props.key);
    (value.children ?? []).forEach(collect);
  };
  collect(paneBody(ui, [withFold], 100, 20, Date.parse(data.endedAt), null, () => {}, undefined, { isOpen: () => false, toggle: () => {} }));
  assert.deepEqual(keys.map((key) => key.split("_")[1]), ["tab", "fold"]);
  nodes.length = 0;
  visit(paneBody(ui, [data], 20, 20, Date.parse(data.endedAt), null, () => {}));
  assert.ok(nodes.slice(1).filter((node) => typeof node.props.width === "number").every((node) => node.props.width <= 18));
});

test("pane composer maps steer/queue/interrupt to companion argv, derives plugin data from view path, preserves in-flight typing, and skips action buttons in focus", async () => {
  const findAll = (tree, pred, out = []) => {
    if (!tree || typeof tree === "string") return out;
    if (pred(tree)) out.push(tree);
    for (const child of Array.isArray(tree.children) ? tree.children : [tree.children]) findAll(child, pred, out);
    return out;
  };
  const drain = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r)); };
  const cases = [
    {
      delivery: "steer", flag: [], pluginRoot: "/checkout/plugins/codex", dataName: "codex-inline",
      expectedData: "/home/test/.claude/plugins/data/codex-inline",
      okReply: { exitCode: 0, stdout: JSON.stringify({ jobId: "job-a", turnId: "t1" }), stderr: "" },
      failTyped: "typed during fail", failExpected: "rejected msg\ntyped during fail",
    },
    {
      delivery: "queue", flag: ["--queue"], pluginRoot: "/home/test/.claude/plugins/cache/y-cruce-codex/codex/1.0.0",
      dataName: "codex-y-cruce-codex", expectedData: "/home/test/.claude/plugins/data/codex-y-cruce-codex",
      okReply: { exitCode: 0, stdout: JSON.stringify({ jobId: "job-a", queued: true, queuedJobId: "task-q1" }), stderr: "" },
      failTyped: "rejected msg\ntyped during fail", failExpected: "rejected msg\ntyped during fail",
    },
    {
      delivery: "interrupt", flag: ["--interrupt"], pluginRoot: "/checkout/plugins/codex", fallback: true,
      expectedData: undefined,
      okReply: { exitCode: 0, stdout: JSON.stringify({ jobId: "job-a", interrupted: true }), stderr: "" },
      failTyped: "brand new", failExpected: "rejected msg\nbrand new",
    },
    {
      delivery: "queue", trigger: "submit", finished: true, flag: ["--queue"], pluginRoot: "/checkout/plugins/codex", dataName: "codex-inline",
      expectedData: "/home/test/.claude/plugins/data/codex-inline",
      okReply: { exitCode: 0, stdout: JSON.stringify({ jobId: "job-a", queued: true, queuedJobId: "task-q2" }), stderr: "" },
      failTyped: "typed during fail", failExpected: "rejected msg\ntyped during fail",
    },
  ];
  for (const { delivery, trigger, finished, flag, pluginRoot, dataName, fallback, expectedData, okReply, failTyped, failExpected } of cases) {
    const calls = [];
    let nextGate = null;
    const pane = await paneHarness(new Map(), undefined, "session", {
      pluginRoot,
      dataName,
      fallback,
      workspaceRoot: "/work/repo-a",
      dirs: ["/work/repo-a"],
      messageRun: (argv, init) => {
        const promptFile = argv[argv.indexOf("--prompt-file") + 1];
        calls.push({ argv, init, body: pane.files.get(promptFile), promptFile });
        return nextGate.promise;
      },
    });
    if (finished) {
      const endedAt = new Date().toISOString();
      pane.files.set(pane.jobPath, { ...pane.files.get(pane.jobPath), status: "completed", completedAt: endedAt });
      pane.files.set(pane.viewPath, { ...pane.live, status: "completed", activeRoundId: null, endedAt });
      pane.listing[0].status = "completed";
      pane.listing[0].live = false;
      pane.touch();
      await pane.tick();
    }
    const viaSubmit = trigger === "submit" || delivery === "steer";
    const expectedFull = finished ? "⏎ new round · starts a follow-up in this thread" : "⏎ steer · ctrl+x ⏎ queue · ctrl+x ctrl+s interrupt";
    const expectedShort = finished ? "⏎ new round · same thread" : "⏎ steer · ^x⏎ queue · ^x^s interrupt";
    const expectedClipped = finished ? "⏎ new round · same thread" : "⏎ steer · ^x⏎ queue · ^x^s ";
    const expectedSubmitLabel = finished ? "new round" : "steer";
    const fire = (tree, text) => {
      const box = findAll(tree, (n) => n.type === "Input")[0];
      const q = findAll(tree, (n) => n.type === "Button" && n.action === "chat:queueSubmit")[0];
      const i = findAll(tree, (n) => n.type === "Button" && n.action === "chat:sendNow")[0];
      if (viaSubmit) box.onSubmit(text);
      else if (delivery === "queue") q.onPress();
      else i.onPress();
    };
    // Before Input focus, action buttons stay unmounted so they cannot catch chords elsewhere.
    const unfocused = await pane.renderTree({ isFocused: false });
    assert.equal(findAll(unfocused, (n) => n.type === "Button" && n.action).length, 0);
    const initialInput = findAll(unfocused, (n) => n.type === "Input")[0];
    assert.equal(initialInput.rows, 1);
    assert.equal(initialInput.submitLabel, expectedSubmitLabel);
    assert.equal(initialInput.placeholder, expectedFull);
    assert.equal(findAll(await pane.renderTree({ bodyColumns: 48, isFocused: false }), (n) => n.type === "Input")[0].placeholder, expectedShort);
    assert.equal(findAll(await pane.renderTree({ bodyColumns: 32, isFocused: false }), (n) => n.type === "Input")[0].placeholder, expectedClipped);
    await pane.focus(initialInput.key);
    const focused = await pane.renderTree({ isFocused: true });
    const input = findAll(focused, (n) => n.type === "Input")[0];
    assert.equal(input.placeholder.trimEnd(), expectedFull);
    assert.equal(input.placeholder.length, 95);
    assert.ok(findAll(focused, (n) => n.type === "Button" && n.action === "chat:queueSubmit")[0]);
    assert.ok(findAll(focused, (n) => n.type === "Button" && n.action === "chat:sendNow")[0]);
    // Empty text does not send.
    input.onInput("   ");
    fire(focused, "   ");
    await drain();
    assert.equal(calls.length, 0);
    // Typing updates draft without mutating Input.key or Input.value across redraws.
    input.onInput("fix tests");
    const duringEdit = findAll(await pane.renderTree({ isFocused: true }), (n) => n.type === "Input")[0];
    assert.equal(duringEdit.key, input.key);
    assert.equal(duringEdit.value, "");
    // Start in-flight send and verify duplicate triggers are ignored.
    nextGate = Promise.withResolvers();
    fire(focused, "fix tests");
    await drain();
    assert.equal(calls.length, 1);
    fire(focused, "fix tests");
    input.onSubmit("second attempt");
    await drain();
    assert.equal(calls.length, 1, `${delivery} must ignore duplicate triggers while in flight`);
    const sendingTree = await pane.renderTree({ isFocused: true });
    assert.equal(findAll(sendingTree, (n) => n.type === "Input")[0].placeholder.trimEnd(), `Sending (${delivery})…`);
    assert.deepEqual(calls[0].argv, [
      "node", `${pluginRoot}/scripts/codex-companion.mjs`, "message", "job-a", ...flag,
      "--prompt-file", calls[0].promptFile, "--cwd", "/work/repo-a", "--json",
    ]);
    assert.equal(calls[0].init.cwd, "/work/repo-a");
    assert.equal(calls[0].init.timeoutMs, 300_000);
    assert.equal(calls[0].init.env.CODEX_COMPANION_SESSION_ID, "session");
    assert.equal(calls[0].init.env.CLAUDE_PLUGIN_DATA, expectedData);
    assert.equal(calls[0].body, "[From user via tasks pane]\nfix tests");
    // Success clears draft, bumps Input.key, removes temp file, and shows no receipt or extra row.
    nextGate.resolve(okReply);
    await drain();
    assert.equal(pane.files.has(calls[0].promptFile), false);
    const afterOk = await pane.renderTree({ isFocused: true });
    const clearedInput = findAll(afterOk, (n) => n.type === "Input")[0];
    assert.notEqual(clearedInput.key, input.key);
    assert.equal(clearedInput.value, "");
    assert.equal(clearedInput.placeholder.trimEnd(), expectedFull);
    assert.doesNotMatch(JSON.stringify(afterOk), /Sent \(steer\)|Submitted \(steer\)|Queued as|Interrupted & sent|Sending \(/);
    assert.equal(findAll(afterOk, (n) => n.type === "Text" && n.color === "red").length, 0);
    const bottomRow = afterOk.children[0].children.at(-1);
    assert.equal(bottomRow.children[0].children, "─".repeat(97));
    assert.deepEqual(bottomRow.children.slice(1).map((n) => n.key), ["codex_act_queue", "codex_act_interrupt"]);
    // Typing while a send is in flight survives completion without losing the new draft.
    clearedInput.onInput("first msg");
    nextGate = Promise.withResolvers();
    fire(afterOk, "first msg");
    await drain();
    clearedInput.onInput(viaSubmit ? "typed in flight" : "first msg\ntyped in flight");
    nextGate.resolve(okReply);
    await drain();
    const afterMidOk = await pane.renderTree({ isFocused: true });
    let nextTree = afterMidOk;
    if (viaSubmit) {
      assert.equal(findAll(afterMidOk, (n) => n.type === "Input")[0].key, clearedInput.key);
      await pane.close();
      const reopened = await pane.renderTree({ isFocused: true });
      const reopenedInput = findAll(reopened, (n) => n.type === "Input")[0];
      assert.equal(reopenedInput.value, "typed in flight");
      await pane.focus(reopenedInput.key);
      nextTree = await pane.renderTree({ isFocused: true });
    } else {
      const strippedInput = findAll(afterMidOk, (n) => n.type === "Input")[0];
      assert.notEqual(strippedInput.key, clearedInput.key);
      assert.equal(strippedInput.value, "typed in flight");
    }
    // Failure preserves draft text and renders companion reason in red.
    const beforeFailInput = findAll(nextTree, (n) => n.type === "Input")[0];
    beforeFailInput.onInput("keep draft");
    nextGate = Promise.withResolvers();
    fire(nextTree, "keep draft");
    await drain();
    nextGate.resolve({ exitCode: 1, stdout: "", stderr: "cannot deliver right now\n" });
    await drain();
    const afterFail = await pane.renderTree({ isFocused: true });
    const keptInput = findAll(afterFail, (n) => n.type === "Input")[0];
    assert.notEqual(keptInput.key, beforeFailInput.key);
    assert.equal(keptInput.value, "keep draft");
    const errText = findAll(afterFail, (n) => n.type === "Text" && n.color === "red")[0];
    assert.match(errText.children, /cannot deliver right now/);
    // Failure after in-flight typing preserves both rejected text and newly typed text without duplicating.
    keptInput.onInput("rejected msg");
    assert.equal(findAll(await pane.renderTree({ isFocused: true }), (n) => n.type === "Text" && n.color === "red").length, 0);
    nextGate = Promise.withResolvers();
    fire(afterFail, "rejected msg");
    await drain();
    keptInput.onInput(failTyped);
    nextGate.resolve({ exitCode: 1, stdout: "", stderr: "still busy\n" });
    await drain();
    const afterMidFail = await pane.renderTree({ isFocused: true });
    const mergedInput = findAll(afterMidFail, (n) => n.type === "Input")[0];
    assert.notEqual(mergedInput.key, keptInput.key);
    assert.equal(mergedInput.value, failExpected);
    // Focus skips action and fold buttons in both directions; narrow pane degrades hint.
    assert.equal((await pane.focus("codex_act_queue")).element, "codex_tab_record-a");
    assert.equal((await pane.focus(undefined)).element, undefined);
    assert.equal((await pane.focus("codex_fold_1")).element, mergedInput.key);
    const narrow = JSON.stringify(await pane.renderTree({ bodyColumns: 32, isFocused: false }));
    assert.match(narrow, /still busy/);
  }
});

test("pane opens with transparent background and paints root Box only when paneBackground is configured", async () => {
  const manifest = JSON.parse(fs.readFileSync(new URL("../plugins/codex/.claude-plugin/plugin.json", import.meta.url), "utf8"));
  assert.equal(manifest.userConfig.paneBackground.default, "");

  // All three ui.open entry points (auto-open, /codex:tasks, AbovePrompt button) pass backgroundColor: 'transparent'.
  const pane = await paneHarness(new Map(), undefined, "session", { watch: false });
  assert.equal(pane.opened.length, 1);
  assert.equal(pane.opened[0].backgroundColor, "transparent");
  await pane.close("person");
  const band = await pane.band();
  await band.children[0].onPress();
  assert.equal(pane.opened.length, 2);
  assert.equal(pane.opened[1].backgroundColor, "transparent");
  await pane.close("person");
  await pane.command("");
  assert.equal(pane.opened.length, 3);
  assert.equal(pane.opened[2].backgroundColor, "transparent");

  const node = (type) => (props) => ({ type, props, children: Array.isArray(props.children) ? props.children : props.children != null ? [props.children] : [] });
  const ui = Object.fromEntries(["Box", "Text", "Code", "Markdown", "Button"].map((type) => [type, node(type)]));
  const thread = {
    schemaVersion: 1, recordId: "task-bg", jobId: "task-bg", label: "bg", status: "completed",
    startedAt: "2026-09-21T01:00:00Z", endedAt: "2026-09-21T01:01:00Z", threadId: "t", turnId: null,
    activeCommands: [], lastMessage: null, files: [], usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, complete: true },
    pendingQuestion: null, history: { committedSeq: "1", continuity: "complete" }, tail: [],
  };
  for (const [input, expected] of [
    [undefined, undefined],
    ["", undefined],
    ["   ", undefined],
    ["transparent", undefined],
    ["#1e1e1e", "#1e1e1e"],
    [" rgb(42,42,42) ", "rgb(42,42,42)"],
  ]) {
    for (const threads of [[], [thread]]) {
      const root = paneBody(ui, threads, 80, 20, Date.parse(thread.endedAt), null, () => {}, input);
      assert.equal(root.props.backgroundColor, expected);
      assert.equal("backgroundColor" in root.props, expected !== undefined);
    }
  }
});

test("supportsMidTurnSubmit requires Claude Code 2.1.335 or newer", () => {
  for (const [version, expected] of [
    [undefined, false],
    ["", false],
    ["2.1.312", false],
    ["2.1.334", false],
    ["2.1.335", true],
    ["2.1.336", true],
    ["2.1.340-dev.20261209", true],
    ["2.2.0", true],
    ["3.0.0", true],
  ]) {
    assert.equal(supportsMidTurnSubmit(version), expected, String(version));
  }
});

for (const [entrypoint, starts] of [["claude-desktop", true], ["sdk-ts", false]]) {
  test(`non-interactive reload in ${entrypoint} ${starts ? "starts" : "defers"} polling without a turn or render`, async (t) => {
    isolateTestEnvironment(t);
    const sessionId = "idle-reload";
    const submitted = [];
    const pane = await paneHarness(new Map(), undefined, sessionId, {
      entrypoint, push: true, version: "2.1.341", isInteractive: false, surfaces: [],
      submit: async (args) => { submitted.push(args); return {}; },
    });
    assert.equal(pane.timers.has(2000), starts);
    const job = { ...pane.files.get(pane.jobPath), status: "completed" };
    const stateDir = path.join(process.env.CLAUDE_PLUGIN_DATA, "state", "main");
    const event = directorEvent(job, "job.completed", {}, stateDir);
    new DirectorPublisher().publish(job, "job.completed", {}, stateDir);
    await pane.tick();
    if (starts) await waitFor(() => wasDelivered(event), "idle completion accepted", 2000);
    await pane.tick();
    assert.deepEqual(submitted, starts ? [{ text: event.text, wait: false }] : []);
  });
}

test("mod-native async push delivers a completion queued by both pane reconciliation and the outbox once", async (t) => {
  for (const [name, directorAgentId] of [["main session", undefined], ["subagent", "agent-completion"]]) {
    await t.test(name, async (t) => {
      isolateTestEnvironment(t);
      const sessionId = "session-mod-completion";
      const stateDir = path.join(process.env.CLAUDE_PLUGIN_DATA, "state", "main");
      const director = directorChannel();
      const submitted = [];
      const reserved = [];
      const forwarded = [];
      const pane = await paneHarness(new Map(), undefined, sessionId, {
        push: true, version: "2.1.340", watch: false, director,
        submit: async (args) => { submitted.push(args); return {}; },
        send: async (args) => { forwarded.push(args); return { isDelivered: true }; },
        ingressRun: async (args, init) => {
          if (args[2] !== "reserve") return ingressRun(args, init);
          const payload = JSON.parse(init.stdin);
          reserved.push(payload.items.map((item) => item.eventId));
          // Use the real outbox directory for the descriptor from the pane's virtual filesystem.
          payload.items = payload.items.map((item) => item.eventId ? item : { ...item, stateDir });
          return ingressRun(args, { ...init, stdin: JSON.stringify(payload) });
        },
      });

      const job = { ...pane.files.get(pane.jobPath), label: pane.live.label, directorAgentId, status: "completed", result: { rawOutput: "Full completion result" } };
      const event = directorEvent(job, "job.completed", {}, stateDir);
      new DirectorPublisher().publish(job, "job.completed", {}, stateDir);
      pane.files.set(pane.jobPath, job);
      pane.list([{ ...pane.listing[0], status: "completed", live: false }]);
      await pane.tick();
      await waitFor(() => wasDelivered(event) && director.inFlight.size === 0, "completion accepted", 2000);
      await pane.tick();

      assert.deepEqual(submitted, directorAgentId ? [] : [{ text: event.text, wait: false }]);
      assert.deepEqual(forwarded, directorAgentId ? [{ to: { agentId: directorAgentId },
        text: `Codex event job=${event.jobId} cwd=${event.cwd} eventId=${event.eventId}\n${event.text}` }] : []);
      assert.deepEqual(reserved, [[undefined, event.eventId]], "both queue entries were consumed by the first flush");
    });
  }
});

test("mod-native async push drains outbox with full text, blocks channel double-delivery, survives Stop/session switch, and does not block /goal hold release", async (t) => {
  const dir = makeTempDir("mod-push-");
  const dataDir = path.join(dir, "plugin-data");
  const stateDir = path.join(dataDir, "state", "main");
  const savedPluginData = process.env.CLAUDE_PLUGIN_DATA;
  process.env.CLAUDE_PLUGIN_DATA = dataDir;
  t.after(() => {
    if (savedPluginData === undefined) delete process.env.CLAUDE_PLUGIN_DATA;
    else process.env.CLAUDE_PLUGIN_DATA = savedPluginData;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // Publish an outbox-only ACP approval (not in history replay) with a long detail.
  const longDetail = `Allow running ${"x".repeat(260)} tail-marker`;
  const job = { id: "job-a", sessionId: "session-mod", workspaceRoot: "/work", label: "Alpha task", status: "running" };
  const pub = new DirectorPublisher();
  const eventId = pub.publish(job, "question.opened", { requestId: "perm-1", questions: [{ id: "q1", question: longDetail }] }, stateDir);
  const outboxEvent = directorEvent(job, "question.opened", { requestId: "perm-1", questions: [{ id: "q1", question: longDetail }] }, stateDir);
  assert.equal(outboxEvent.eventId, eventId);

  const director = directorChannel();
  const toolCalls = [];
  const submitted = [];
  let submitGate = null;
  let reserveGate = null;
  let reserveStarted = null;
  let targetReserveId = null;
  let released = 0;
  let dropNext = true;
  // Surface-less Desktop / stream-json host (isInteractive: false, surfaces: []).
  const pane = await paneHarness(new Map(), { isPlaced: false, reason: "no surface" }, "session-mod", {
    push: true,
    version: "2.1.335",
    ppid: 4242,
    watch: false,
    isInteractive: false,
    surfaces: [],
    director,
    ingressRun: async (args, init) => {
      if (args[2] === "reserve") {
        const payload = JSON.parse(init.stdin);
        for (const item of payload.items ?? []) {
          if (item?.stateDir?.startsWith("/home/test/")) item.stateDir = stateDir;
        }
        init = { ...init, stdin: JSON.stringify(payload) };
        if (reserveGate && payload.items?.some((item) => item?.eventId === targetReserveId)) {
          reserveStarted?.resolve();
          await reserveGate.promise;
        }
      }
      if (args[2] === "release") released++;
      return ingressRun(args, init);
    },
    toolCall: async (request) => { toolCalls.push(request); return { result: { taskId: `hold-${toolCalls.length}` } }; },
    submit: async (args) => {
      submitted.push(args);
      if (submitGate) await submitGate.promise;
      if (dropNext) {
        dropNext = false;
        return { drop: "the session was stopped and nobody has sent input since" };
      }
      return { text: args.text };
    },
    replay: async () => '{"type":"end","nextCursor":"0"}',
  });
  // First turn.start bootstraps surface-less stream-json session without arming event Monitors.
  await pane.startTurn();
  await waitFor(() => submitted.length >= 1, "first submit", 2000);
  assert.equal(toolCalls.filter((r) => !isHold(r)).length, 0);
  assert.equal(submitted[0].wait, false);
  // Full unclipped text (including job ID and tail marker) is submitted, not a clipped display line.
  assert.match(submitted[0].text, /job=job-a/);
  assert.match(submitted[0].text, /tail-marker/);
  // Stop drop left the event un-receipted in the outbox.
  await waitFor(() => !director.inFlight.has(eventId), "inFlight cleared after Stop drop", 2000);
  assert.equal(wasDelivered(outboxEvent), false);

  // Hold the retry submit in flight: verify (a) channel ingress cannot double-admit,
  // and (b) /goal hold release still runs on subsequent poll ticks while submit waits.
  submitGate = Promise.withResolvers();
  await pane.goal("watch tests", "Goal set");
  assert.equal(toolCalls.filter(isHold).length, 1);
  await pane.tick();
  await waitFor(() => submitted.length >= 2 && director.inFlight.has(eventId), "second submit in flight", 2000);

  // Concurrent channel admission for the same event must drop while pane submit is in flight.
  const ref = Buffer.from(JSON.stringify({ eventId, sessionId: "session-mod", stateDir })).toString("base64url");
  const channelResult = await pane.prompt(
    { origin: { kind: "channel", server: "plugin:codex:director" }, text: `<channel session="session-mod" delivery="${ref}">dup</channel>` },
    async (e) => e,
  );
  assert.match(channelResult.drop, /in flight/);

  // Job finishes while submit is still waiting: next poll tick still runs and releases /goal hold.
  pane.list([{ ...pane.listing[0], status: "completed", live: false }]);
  pane.live.status = "completed";
  pane.live.endedAt = new Date().toISOString();
  pane.touch();
  await pane.tick();
  await waitFor(() => toolCalls.some((r) => r.tool === "TaskStop"), "TaskStop for /goal hold", 2000);
  assert.ok(toolCalls.some((r) => r.tool === "TaskStop"), "pending submit must not block /goal hold release");

  // Release submit gate: outboxEvent and the queued job.completed both drain cleanly.
  const releaseGate = submitGate;
  submitGate = null;
  releaseGate.resolve();
  await waitFor(() => wasDelivered(outboxEvent) && submitted.length >= 3 && director.inFlight.size === 0, "delivery + job.completed drain", 2000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(director.inFlight.size, 0);

  // Stale session switch while reserve is in flight must release without calling prompt.submit.
  const job2 = { id: "job-b", sessionId: "session-mod", workspaceRoot: "/work", label: "Beta task", status: "running" };
  const event2 = directorEvent(job2, "director.notified", { notificationId: "n-1", message: "stale check" }, stateDir);
  pub.publish(job2, "director.notified", { notificationId: "n-1", message: "stale check" }, stateDir);
  const beforeSwitch = submitted.length;
  const beforeRelease = released;
  targetReserveId = event2.eventId;
  reserveStarted = Promise.withResolvers();
  reserveGate = Promise.withResolvers();
  void pane.tick();
  await within(reserveStarted.promise, 2000, "reserve did not start for outbox event2");
  await pane.end("clear");
  reserveGate.resolve();
  await waitFor(() => released > beforeRelease, "stale reserve release", 2000);
  assert.equal(submitted.length, beforeSwitch);
  assert.equal(wasDelivered(event2), false);
});

test("desktop pane keeps fold focus without switching tasks and skips clock redraws while input is focused", async () => {
  const findAll = (tree, pred, out = []) => {
    if (!tree || typeof tree === "string") return out;
    if (pred(tree)) out.push(tree);
    for (const child of Array.isArray(tree.children) ? tree.children : [tree.children]) findAll(child, pred, out);
    return out;
  };
  const now = Date.parse("2026-12-10T01:00:00Z");
  const base = "/home/test/.claude/plugins/data/codex/state/main";
  const viewBPath = `${base}/thread-records/record-b/live-view.json`;
  const liveB = {
    schemaVersion: 1, recordId: "record-b", jobId: "job-b", label: "Beta task",
    status: "running", startedAt: new Date(now + 1000).toISOString(), endedAt: null,
    activeRoundId: "job-b", latestRoundId: "job-b", rounds: [], tail: [],
    activeCommands: [], files: [], pendingQuestion: null, lastMessage: null,
    usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, complete: false },
    history: { continuity: "complete", committedSeq: "0" },
  };
  const pane = await paneHarness(new Map(), { isPlaced: true }, "session", {
    now,
    watch: false,
    preset: [[viewBPath, liveB]],
  });
  pane.list([
    ...pane.listing,
    { id: "record-b", recordId: "record-b", jobId: "job-b", label: liveB.label, status: "running", live: true, sessionIds: ["session"], viewPath: viewBPath, historyAvailable: false, directorPush: true },
  ]);
  await pane.tick();

  // Render on Desktop and select the second task (record-a; record-b is first because it started later).
  const initial = await pane.renderTree({ isFocused: true }, "desktop");
  const tabA = findAll(initial, (n) => n.type === "Button" && n.key === "codex_tab_record-a")[0];
  assert.ok(tabA);
  tabA.onPress();
  assert.equal(pane.focusCalls.length, 0, "Desktop select must not call $.ui.focus");

  const selectedTree = await pane.renderTree({ isFocused: true }, "desktop");
  const inputA = findAll(selectedTree, (n) => n.type === "Input")[0];
  assert.equal(inputA.key, "codex_input_record-a_0");

  // Focusing a fold twice in a row on Desktop must keep element unchanged, not switch tasks, and not redraw.
  const invBeforeFold = pane.invalidations.length;
  assert.equal((await pane.focus("codex_fold_1")).element, "codex_fold_1");
  assert.equal((await pane.focus("codex_fold_1")).element, "codex_fold_1");
  assert.equal(pane.invalidations.length, invBeforeFold);
  const afterFold = await pane.renderTree({ isFocused: true }, "desktop");
  assert.equal(findAll(afterFold, (n) => n.type === "Input")[0].key, "codex_input_record-a_0");

  // While input is focused on Desktop, the 1s clock tick skips ui.invalidate('ui.render').
  assert.equal((await pane.focus(inputA.key)).element, inputA.key);
  const invBeforeTick = pane.invalidations.length;
  pane.advance(2000);
  await pane.clockTick();
  pane.advance(2000);
  await pane.clockTick();
  assert.equal(pane.invalidations.length, invBeforeTick, "clock tick must not redraw while Desktop input is focused");

  // Moving focus away from the input restores the clock's redraws, ten seconds apart.
  assert.equal((await pane.focus("codex_fold_1")).element, "codex_fold_1");
  pane.advance(10000);
  await pane.clockTick();
  await pane.clockTick();
  assert.equal(pane.invalidations.length, invBeforeTick + 1, "clock tick must resume redrawing after focus leaves input");
});

test("desktop send button and Enter submit share the same send, clear, and error-restore path", async () => {
  const findAll = (tree, pred, out = []) => {
    if (!tree || typeof tree === "string") return out;
    if (pred(tree)) out.push(tree);
    for (const child of Array.isArray(tree.children) ? tree.children : [tree.children]) findAll(child, pred, out);
    return out;
  };
  const drain = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r)); };

  for (const [finished, expectedFlag] of [[false, []], [true, ["--queue"]]]) {
    const calls = [];
    let gate = null;
    const pane = await paneHarness(new Map(), { isPlaced: true }, "session", {
      watch: false,
      messageRun: (argv) => {
        const promptFile = argv[argv.indexOf("--prompt-file") + 1];
        calls.push({ argv, body: pane.files.get(promptFile) });
        return gate.promise;
      },
    });
    if (finished) {
      const endedAt = new Date().toISOString();
      pane.files.set(pane.jobPath, { ...pane.files.get(pane.jobPath), status: "completed", completedAt: endedAt });
      pane.files.set(pane.viewPath, { ...pane.live, status: "completed", activeRoundId: null, endedAt });
      pane.listing[0].status = "completed";
      pane.listing[0].live = false;
      pane.touch();
      await pane.tick();
    }

    const tree = await pane.renderTree({ isFocused: true }, "desktop");
    const input = findAll(tree, (n) => n.type === "Input")[0];
    const sendBtn = findAll(tree, (n) => n.type === "Button" && n.key === "codex_btn_submit")[0];
    assert.equal(input.submitLabel, undefined);
    assert.ok(sendBtn);

    // Empty draft does not send via button or Enter.
    input.onInput("   ");
    sendBtn.onPress();
    input.onSubmit("   ");
    await drain();
    assert.equal(calls.length, 0);

    // Clicking ↑ sends draft via the same companion command and ignores duplicate clicks while in flight.
    input.onInput("via button");
    gate = Promise.withResolvers();
    sendBtn.onPress();
    sendBtn.onPress();
    input.onSubmit("duplicate enter");
    await drain();
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].argv.slice(2, 4 + expectedFlag.length), ["message", "job-a", ...expectedFlag]);
    assert.equal(calls[0].body, "[From user via tasks pane]\nvia button");
    gate.resolve({ exitCode: 0, stdout: "{}", stderr: "" });
    await drain();
    const afterOk = await pane.renderTree({ isFocused: true }, "desktop");
    const clearedInput = findAll(afterOk, (n) => n.type === "Input")[0];
    assert.notEqual(clearedInput.key, input.key);
    assert.equal(clearedInput.value, "");

    // Enter sends through the same path and failure via button restores draft with error notice.
    clearedInput.onInput("via enter");
    gate = Promise.withResolvers();
    clearedInput.onSubmit("via enter");
    await drain();
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1].argv.slice(2, 4 + expectedFlag.length), ["message", "job-a", ...expectedFlag]);
    assert.equal(calls[1].body, "[From user via tasks pane]\nvia enter");
    gate.resolve({ exitCode: 0, stdout: "{}", stderr: "" });
    await drain();

    const beforeFail = await pane.renderTree({ isFocused: true }, "desktop");
    const failInput = findAll(beforeFail, (n) => n.type === "Input")[0];
    const failBtn = findAll(beforeFail, (n) => n.type === "Button" && n.key === "codex_btn_submit")[0];
    failInput.onInput("restore me");
    gate = Promise.withResolvers();
    failBtn.onPress();
    await drain();
    gate.resolve({ exitCode: 1, stdout: "", stderr: "delivery failed\n" });
    await drain();
    const afterFail = await pane.renderTree({ isFocused: true }, "desktop");
    assert.equal(findAll(afterFail, (n) => n.type === "Input")[0].value, "restore me");
    assert.match(JSON.stringify(afterFail), /delivery failed/);
  }
});

test("desktop pane buckets overflowing content, freezes trace while scrolled up, keeps bucket until pinned, and unfreezes on return or send", async () => {
  const findAll = (tree, pred, out = []) => {
    if (!tree || typeof tree === "string") return out;
    if (pred(tree)) out.push(tree);
    for (const child of Array.isArray(tree.children) ? tree.children : [tree.children]) findAll(child, pred, out);
    return out;
  };
  const pane = await paneHarness(new Map(), { isPlaced: true }, "session", {
    watch: false,
    messageRun: async () => ({ exitCode: 0, stdout: "{}", stderr: "" }),
  });
  const nowIso = new Date().toISOString();
  pane.live.lastMessage = { kind: "assistant", text: "initial-msg", at: nowIso };
  pane.live.tail = [
    { seq: "1", at: nowIso, type: "command.completed", text: "$ echo hi", exitCode: 0, durationMs: 10 },
    { seq: "2", at: nowIso, type: "message.completed", text: "assistant: initial-msg", body: "initial-msg", from: "0" },
  ];
  pane.touch();
  await pane.tick();
  const renderDesktop = () => pane.renderTree({ isFocused: false, scroll: { bodyRows: 28, offset: 0 } }, "desktop");

  // Under one screen: minHeight stays at bodyRows with normal top-aligned trace.
  const initial = await renderDesktop();
  assert.equal(initial.minHeight, 28);
  assert.equal(initial.children[0].justifyContent, undefined);

  // Overflow beyond one screen allocates a bucket (+half-screen headroom = 14); <= bucket + 1 passes through, > bucket + 1 bumps.
  const invBefore = pane.invalidations.length;
  // The first rows reported for a task still measure the tree drawn before it,
  // and +1 row ceiling rounding on a 1-screen task (29 for bodyRows=28) must not allocate a bucket.
  await pane.scroll(472, 28, 500, "plugin");
  await pane.scroll(472, 28, 500, "plugin");
  await pane.scroll(0, 28, 29, "plugin");
  assert.equal(pane.invalidations.length, invBefore);
  assert.equal((await renderDesktop()).minHeight, 28);
  await pane.scroll(8, 28, 36, "plugin");
  assert.equal(pane.invalidations.length, invBefore + 1);
  const r1 = await renderDesktop();
  assert.equal(r1.minHeight, 50);
  assert.equal(r1.justifyContent, "flex-end");
  assert.equal(r1.children[0].minHeight, 28);
  assert.equal(r1.children[0].children[0].justifyContent, undefined);
  assert.equal(r1.children[0].children[0].minWidth, undefined);

  // Growing the pane taller while pinned drops any oversized bucket.
  const taller = await pane.renderTree({ isFocused: false, scroll: { bodyRows: 36, offset: 0 } }, "desktop");
  assert.equal(taller.minHeight, 36);
  assert.equal(taller.justifyContent, undefined);

  // Restore bodyRows=28 and re-allocate bucket to continue the remaining assertions.
  await renderDesktop();
  await pane.scroll(8, 28, 36, "plugin");
  assert.equal((await renderDesktop()).minHeight, 50);

  const invAfterAlloc = pane.invalidations.length;
  await pane.scroll(23, 28, 51, "plugin");
  assert.equal(pane.invalidations.length, invAfterAlloc);
  await pane.scroll(24, 28, 52, "plugin");
  assert.equal(pane.invalidations.length, invAfterAlloc + 1);
  assert.equal((await renderDesktop()).minHeight, 66);

  // Toggling a fold keeps the bucket intact.
  const foldBtn = findAll(await renderDesktop(), (n) => n.type === "Button" && String(n.key ?? "").startsWith("codex_fold_"))[0];
  assert.ok(foldBtn);
  foldBtn.onPress();
  assert.equal((await renderDesktop()).minHeight, 66);

  // User scrolls up: trace freezes at that moment, folds still toggle, live updates do not pull to end.
  await pane.scroll(10, 28, 66, "person");
  pane.live.lastMessage = { kind: "assistant", text: "new-while-scrolled-up", at: nowIso };
  pane.live.tail = [...pane.live.tail, { seq: "3", at: nowIso, type: "message.completed", text: "assistant: new-while-scrolled-up", body: "new-while-scrolled-up", from: "0" }];
  pane.touch();
  await pane.tick();
  const endScrolls = () => pane.scrollCalls.filter((c) => c.to === "end").length;
  const endsBeforeUp = endScrolls();
  const whileUp = await renderDesktop();
  const whileUpText = JSON.stringify(whileUp);
  assert.equal(whileUp.minHeight, 66);
  assert.match(whileUpText, /initial-msg/);
  assert.doesNotMatch(whileUpText, /new-while-scrolled-up/);
  assert.equal(endScrolls(), endsBeforeUp);
  // Folding still toggles on the frozen trace without pulling to end.
  const frozenFold = findAll(whileUp, (n) => n.type === "Button" && String(n.key ?? "").startsWith("codex_fold_"))[0];
  frozenFold.onPress();
  assert.doesNotMatch(JSON.stringify(await renderDesktop()), /echo hi/);
  assert.equal(endScrolls(), endsBeforeUp);

  // Sending from the pane while scrolled up unfreezes and shows latest content.
  const sendInput = findAll(whileUp, (n) => n.type === "Input")[0];
  sendInput.onSubmit("follow-up");
  for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
  assert.match(JSON.stringify(await renderDesktop()), /new-while-scrolled-up/);

  // Scroll up again and complete the task while unpinned: bucket and frozen trace stay intact, status updates to Completed.
  await pane.scroll(10, 28, 66, "person");
  const endedAt = new Date().toISOString();
  pane.files.set(pane.jobPath, { ...pane.files.get(pane.jobPath), status: "completed", completedAt: endedAt });
  pane.files.set(pane.viewPath, {
    ...pane.live,
    status: "completed",
    activeRoundId: null,
    endedAt,
    lastMessage: { kind: "assistant", text: "final-msg", at: endedAt },
    tail: [...pane.live.tail, { seq: "4", at: endedAt, type: "message.completed", text: "assistant: final-msg", body: "final-msg", from: "0" }],
  });
  pane.listing[0].status = "completed";
  pane.listing[0].live = false;
  pane.touch();
  await pane.tick();
  const doneWhileUp = await renderDesktop();
  const doneWhileUpText = JSON.stringify(doneWhileUp);
  assert.equal(doneWhileUp.minHeight, 66);
  assert.match(doneWhileUpText, /Completed/);
  assert.doesNotMatch(doneWhileUpText, /final-msg/);

  // Returning to the bottom unfreezes final output and drops the finished task's bucket.
  await pane.scroll(37, 28, 66, "person");
  const doneAtBottom = await renderDesktop();
  assert.equal(doneAtBottom.minHeight, 28);
  assert.equal(doneAtBottom.children[0].justifyContent, undefined);
  assert.match(JSON.stringify(doneAtBottom), /final-msg/);
});

test("desktop task pane probes Brief top synchronously inside ui.render, clamps scroll-up, and reclaims excess blank", async () => {
  // Model real Desktop behavior: only $.ui.scroll issued synchronously inside
  // ui.render reaches the plugin's ui.scroll hook; deferred calls bypass it and
  // physically jump the viewport.
  const screen = { bodyRows: 28, contentRows: 28, anchorRow: 0, viewportOffset: 0 };
  const pendingScrolls = [];
  const pane = await paneHarness(new Map(), { isPlaced: true }, "session", {
    watch: false,
    onScroll: (request, { syncInRender, scroll }) => {
      const target = request.to?.key === "codex_desktop_top"
        ? screen.anchorRow
        : Math.max(0, screen.contentRows - screen.bodyRows);
      if (!syncInRender) {
        screen.viewportOffset = target;
        return;
      }
      const p = Promise.resolve().then(async () => {
        const res = await scroll(target, screen.bodyRows, screen.contentRows, "plugin");
        if (typeof res?.offset === "number") screen.viewportOffset = res.offset;
      });
      pendingScrolls.push(p);
      return p;
    },
  });
  const drainScrolls = async () => {
    while (pendingScrolls.length) await pendingScrolls.shift();
  };
  const renderDesktop = async () => {
    const tree = await pane.renderTree({ isFocused: false, scroll: { bodyRows: screen.bodyRows, offset: screen.viewportOffset } }, "desktop");
    await drainScrolls();
    return tree;
  };

  // Seed initial 1-screen height, then grow to 36 rows -> bucket allocates 36 + 14 = 50.
  await renderDesktop();
  screen.contentRows = 36;
  await renderDesktop();
  screen.contentRows = 50;
  screen.anchorRow = 14;
  screen.viewportOffset = 22;

  const callsBefore = pane.scrollCalls.length;
  const bucketed = await renderDesktop();
  assert.equal(bucketed.minHeight, 50);
  const batch = pane.scrollCalls.slice(callsBefore);
  assert.equal(batch.length, 2);
  assert.deepEqual(batch[0].to, { key: "codex_desktop_top" });
  assert.equal(batch[0].syncInRender, true);
  assert.equal(batch[1].to, "end");
  assert.equal(batch[1].syncInRender, true);
  // Probe was swallowed (return {}), so the viewport stayed at end instead of jumping to Brief top.
  assert.equal(screen.viewportOffset, 22);
  assert.ok(pane.scrollCalls.every((c) => c.syncInRender === true));

  // Unpainted pane (contentRows === 0) must not wipe the measured anchor row.
  screen.contentRows = 0;
  screen.anchorRow = 0;
  await renderDesktop();
  screen.contentRows = 50;
  screen.anchorRow = 14;
  const clamped = await pane.scroll(4, 28, 50, "person");
  assert.equal(clamped.offset, 14);
  screen.viewportOffset = clamped.offset;

  // While scrolled up, layout changes (e.g. pane narrowing or task list growing) refresh the clamp on the next render without pulling to end.
  screen.anchorRow = 8;
  const endsBeforeUnpinned = pane.scrollCalls.filter((c) => c.to === "end").length;
  await renderDesktop();
  assert.equal(pane.scrollCalls.filter((c) => c.to === "end").length, endsBeforeUnpinned);
  assert.equal(screen.viewportOffset, 14);
  const clampedAfterResize = await pane.scroll(3, 28, 50, "person");
  assert.equal(clampedAfterResize.offset, 8);

  // Return to bottom (re-pin), then trigger a shrink (topRow 25 > headroom 14 + hysteresis 8 -> realRows 45, new bucket 59).
  await pane.scroll(22, 28, 50, "person");
  await pane.scroll(24, 28, 52, "plugin");
  assert.equal((await renderDesktop()).minHeight, 66);
  // Bump once more so we have plenty of blank to shrink (> 22 rows).
  await pane.scroll(40, 28, 68, "plugin");
  assert.equal((await renderDesktop()).minHeight, 82);

  screen.contentRows = 82;
  screen.anchorRow = 37; // realRows = 45 > 29, topRow = 37 > 14 + 8 -> shrinks to 45 + 14 = 59
  const invBeforeShrink = pane.invalidations.length;
  await renderDesktop();
  assert.equal(pane.invalidations.length, invBeforeShrink + 1);
  // Immediate post-shrink render while screen still reports stale 82 rows must keep bucket at 59 (not re-bump to 96).
  const afterShrink = await renderDesktop();
  assert.equal(afterShrink.minHeight, 59);
  assert.equal(pane.invalidations.length, invBeforeShrink + 1);

  // Content shrinks to <= 1 screen (realRows 24 <= 29): probe drops bucket, and stale end contentRows=59 must not re-allocate.
  screen.contentRows = 59;
  screen.anchorRow = 35;
  await renderDesktop();
  const afterDrop = await renderDesktop();
  assert.equal(afterDrop.minHeight, 28);
  // Even an extra render while screen still reports old 59 rows keeps bucket dropped.
  assert.equal((await renderDesktop()).minHeight, 28);
  // Once real 1-screen height (24) is reported, subsequent genuine overflow to 36 allocates cleanly again.
  screen.contentRows = 24;
  screen.anchorRow = 0;
  await renderDesktop();
  screen.contentRows = 36;
  await renderDesktop();
  assert.equal((await renderDesktop()).minHeight, 50);
  assert.ok(pane.scrollCalls.every((c) => c.syncInRender === true));
});
