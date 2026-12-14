import fs from "node:fs";
import path from "node:path";
import net from "node:net";
import os from "node:os";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { listJobs, readJobFile, resolveJobFile, resolveStateDir, writeJobFile, upsertJob } from "../plugins/codex/scripts/lib/state.mjs";
import { JobRuntime } from "../plugins/codex/scripts/lib/job-runtime.mjs";
import { resolveJobHistory } from "../plugins/codex/scripts/lib/history-resolver.mjs";
import { JobEventStore, readHistory } from "../plugins/codex/scripts/lib/job-event-store.mjs";
import { observationThreads } from "../plugins/codex/scripts/lib/observation-paths.mjs";
import { deliveryRoot, pendingEvents } from "../plugins/codex/scripts/lib/director-delivery.mjs";
import { ObservationClient } from "../plugins/codex/scripts/lib/observation-client.mjs";
import { terminalReportsPath } from "../plugins/codex/scripts/lib/job-events.mjs";
import { createBrokerEndpoint, parseBrokerEndpoint } from "../plugins/codex/scripts/lib/broker-endpoint.mjs";
import { isolateTestEnvironment, makeTempDir } from "./helpers.mjs";

const SCRIPT = fileURLToPath(new URL("../plugins/codex/scripts/codex-companion.mjs", import.meta.url));

async function setup(t, customConfig = false) {
  isolateTestEnvironment(t);
  const cwd = fs.realpathSync(makeTempDir());
  const home = makeTempDir();
  const config = customConfig ? path.join(home, "custom-config") : path.join(home, ".claude");
  const env = { ...process.env, HOME: home };
  delete env.CLAUDE_PLUGIN_DATA;
  delete env.CLAUDE_CONFIG_DIR;
  if (customConfig) env.CLAUDE_CONFIG_DIR = config;
  const key = path.basename(resolveStateDir(cwd));
  const put = async (name, id, label, mtime, status = "completed") => {
    process.env.CLAUDE_PLUGIN_DATA = path.join(config, "plugins", "data", name);
    const job = { id, label, kind: "task", jobClass: "task", workspaceRoot: cwd, status,
      startedAt: new Date().toISOString(), completedAt: status === "completed" ? new Date().toISOString() : null,
      threadId: `thread-${name}`, rendered: `result-${label}\n` };
    writeJobFile(cwd, id, job);
    upsertJob(cwd, job);
    const store = await new JobEventStore(cwd, id).initialize({ job });
    store.append({ type: "message.completed", occurredAt: job.startedAt, receivedAt: job.startedAt,
      threadId: job.threadId, source: { message: { method: "item/completed", params: { item: { text: label } } } } });
    await store.close();
    const stateDir = resolveStateDir(cwd);
    fs.utimesSync(path.join(stateDir, "jobs", `${id}.json`), mtime, mtime);
    return { job, stateDir };
  };
  const keepHistoryOnly = ({ job, stateDir }, mtime = 0) => {
    const stateFile = path.join(stateDir, "state.json");
    const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    state.jobs = state.jobs.filter((entry) => entry.id !== job.id);
    fs.writeFileSync(stateFile, `${JSON.stringify(state, null, 2)}\n`);
    fs.unlinkSync(path.join(stateDir, "jobs", `${job.id}.json`));
    if (mtime) fs.utimesSync(path.join(stateDir, "job-history", job.id, "manifest.json"), mtime, mtime);
  };
  const cli = (args, extraEnv = {}) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SCRIPT, "observe", ...args, "--cwd", cwd], { env: { ...env, ...extraEnv } });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (data) => { stdout += data; });
    child.stderr.on("data", (data) => { stderr += data; });
    child.on("error", reject);
    child.on("exit", (code) => resolve({ code, stdout, stderr }));
  });
  return { cwd, env, config, key, put, keepHistoryOnly, cli };
}

test("observationThreads applies finishedAfter only to old terminal threads", async (t) => {
  isolateTestEnvironment(t);
  const cwd = fs.realpathSync(makeTempDir());
  const stateDir = resolveStateDir(cwd);
  const cutoff = Date.parse("2026-09-22T12:00:00.000Z");
  const jobs = [
    { id: "old-terminal", status: "completed", completedAt: "2026-09-22T11:00:00.000Z" },
    { id: "recent-terminal", status: "completed", completedAt: "2026-09-22T12:00:01.000Z" },
    { id: "old-active", status: "running", startedAt: "2026-09-21T00:00:00.000Z" }
  ];
  for (const job of jobs) writeJobFile(cwd, job.id, { ...job, workspaceRoot: cwd });

  assert.deepEqual((await observationThreads(stateDir)).map(({ thread }) => thread.id).sort(),
    ["old-active", "old-terminal", "recent-terminal"]);
  assert.deepEqual((await observationThreads(stateDir, { finishedAfter: cutoff })).map(({ thread }) => thread.id).sort(),
    ["old-active", "recent-terminal"]);
});

test("thread liveness requires a running or queued job file, including an associated queued round", async (t) => {
  isolateTestEnvironment(t);
  const cwd = makeTempDir();
  const stateDir = resolveStateDir(cwd);
  const put = (file, value) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value));
  };
  for (const [id, status, retained] of [["running", "running", true], ["queued", "queued", true],
    ["completed", "completed", true], ["history", "running", false], ["stale-index", "running", false]]) {
    const job = { id, status, workspaceRoot: cwd, pid: process.pid };
    if (retained) writeJobFile(cwd, id, job);
    else if (id === "stale-index") upsertJob(cwd, job);
    else put(path.join(stateDir, "job-history", id, "manifest.json"), { metadata: { job } });
  }
  writeJobFile(cwd, "acp-owner-exit", { id: "acp-owner-exit", status: "running", workspaceRoot: cwd,
    executor: "acp", pid: 2147483647 });
  const recordId = "record-stale";
  const job = { id: "missing-round", status: "running", workspaceRoot: cwd, pid: process.pid };
  put(path.join(stateDir, "job-index", `${job.id}.json`), { schemaVersion: 1, jobId: job.id, roundId: job.id, recordId });
  put(path.join(stateDir, "thread-records", recordId, "rounds", `${job.id}.json`), { job });
  put(path.join(stateDir, "thread-records", recordId, "manifest.json"), {});
  put(path.join(stateDir, "thread-records", recordId, "live-view.json"), {
    jobId: job.id, activeRoundId: job.id, status: "running", rounds: []
  });
  const rows = (await observationThreads(stateDir)).map(({ thread }) => thread);
  assert.deepEqual(rows.filter((thread) => thread.live).map((thread) => thread.id).sort(), ["acp-owner-exit", "queued", "running"]);
  assert.equal(rows.find((thread) => thread.id === recordId).live, false);
  writeJobFile(cwd, "next-round", { id: "next-round", status: "queued", workspaceRoot: cwd, recordId, pid: process.pid });
  assert.equal((await observationThreads(stateDir)).find(({ thread }) => thread.id === recordId).thread.live, true);
});

test("observe threads keeps an unbound running continuation on its failed predecessor's record", async (t) => {
  const { cwd, cli } = await setup(t);
  const env = { CLAUDE_PLUGIN_DATA: process.env.CLAUDE_PLUGIN_DATA };
  const stateDir = resolveStateDir(cwd);
  const first = { id: "first", workspaceRoot: cwd, status: "running", sessionId: "previous", pid: process.pid };
  const runtime = new JobRuntime();
  const owner = {};
  try {
    writeJobFile(cwd, first.id, first);
    await runtime.register(owner, cwd, first.id);
    await runtime.bind(owner, cwd, first.id, "thread");
    writeJobFile(cwd, first.id, { ...first, status: "failed", completedAt: new Date().toISOString() });
    await runtime.finish(cwd, first.id);
  } finally { await runtime.close(); }
  const { recordId, liveView } = await resolveJobHistory(cwd, first.id);
  writeJobFile(cwd, "resume", { ...first, id: "resume", recordId, sessionId: "current", request: { resumeThreadId: "thread" } });

  const poll = await cli(["threads", "--json"], env);
  assert.equal(poll.code, 0, poll.stderr);
  const { threads } = JSON.parse(poll.stdout);
  assert.deepEqual(threads.map(thread => thread.id), [recordId]);
  assert.equal(threads[0].status, "running");
  assert.equal(threads[0].endedAt, null);
  assert.ok(threads[0].sessionIds.includes("current"));
  assert.equal(threads[0].viewPath, liveView);
  const view = await cli(["view-path", "resume"], env);
  assert.equal(view.code, 0, view.stderr);
  assert.equal(view.stdout.trim(), liveView);
  assert.equal(fs.existsSync(path.join(stateDir, "job-history", "resume")), false);
});

test("observe creates a readable legacy view when a continuation ends before binding", async (t) => {
  const { cwd, cli } = await setup(t);
  for (const [command, status] of [["threads", "failed"], ["view-path", "cancelled"]]) {
    await t.test(command, async () => {
      const job = { id: status, workspaceRoot: cwd, status, recordId: "original", completedAt: new Date().toISOString() };
      writeJobFile(cwd, job.id, job);
      const result = await cli(command === "threads" ? [command, "--json"] : [command, job.id],
        { CLAUDE_PLUGIN_DATA: process.env.CLAUDE_PLUGIN_DATA });
      assert.equal(result.code, 0, result.stderr);
      const file = command === "threads" ? JSON.parse(result.stdout).threads[0].viewPath : result.stdout.trim();
      const view = readJobFile(file);
      assert.equal(view.jobId, job.id);
      assert.equal(view.status, status);
      assert.equal(view.history.continuity, "legacy");
    });
  }
});

test("observation keeps a job's endpoint when broker.json and fallback options name its replacement", async (t) => {
  isolateTestEnvironment(t);
  const cwd = makeTempDir();
  const endpoint = createBrokerEndpoint(makeTempDir("cxo-own-"));
  const stateDir = resolveStateDir(cwd);
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, "broker.json"), JSON.stringify({ endpoint: "unix:/wrong/new-broker" }));
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.once("data", (data) => socket.write(`${JSON.stringify({ id: JSON.parse(data).id, result: { observationVersion: 1 } })}\n`));
  });
  await new Promise((resolve) => server.listen(parseBrokerEndpoint(endpoint).path, resolve));
  t.after(async () => { for (const socket of sockets) socket.destroy(); await new Promise((resolve) => server.close(resolve)); });
  const client = await ObservationClient.connect(cwd, { stateDir, fallback: true,
    job: { controlEndpoint: endpoint }, brokerEndpoint: "unix:/wrong/new-broker" });
  client.close();
});

test("pane polling publishes a dead ACP owner's failure once to its owning director session", async (t) => {
  const { cwd, config, cli } = await setup(t);
  process.env.CLAUDE_PLUGIN_DATA = path.join(config, "plugins", "data", "codex-market");
  const stateDir = resolveStateDir(cwd);
  const job = { id: "dead-acp", status: "running", executor: "acp", pid: 2147483647,
    workspaceRoot: cwd, sessionId: "owner", directorPush: true };
  writeJobFile(cwd, job.id, job);
  upsertJob(cwd, job);
  await observationThreads(stateDir, { sessionId: "someone-else" });
  assert.equal(pendingEvents(deliveryRoot(stateDir), "owner").length, 0);
  // The pane supplies the session id but discovers the store without CLAUDE_PLUGIN_DATA.
  const poll = await cli(["threads", "--json"], { CODEX_COMPANION_SESSION_ID: "owner" });
  assert.equal(poll.code, 0, poll.stderr);
  const { endedAt } = JSON.parse(poll.stdout).threads[0];
  assert.equal(readJobFile(resolveJobFile(cwd, job.id)).completedAt, endedAt);
  await observationThreads(stateDir, { sessionId: "owner" });
  const events = pendingEvents(deliveryRoot(stateDir), "owner");
  assert.equal(events.length, 1);
  assert.match(events[0].text, /job.failed: owner process exited/);
  assert.equal(readJobFile(resolveJobFile(cwd, job.id)).status, "failed");
  const indexed = listJobs(cwd).find(value => value.id === job.id);
  assert.equal(indexed.status, "failed");
  assert.equal(indexed.completedAt, endedAt);
});

test("pane reconciliation closes a stale ACP round at the job's original owner-exit time", async (t) => {
  isolateTestEnvironment(t);
  const cwd = fs.realpathSync(makeTempDir()), stateDir = resolveStateDir(cwd);
  const pid = spawnSync(process.execPath, ["-e", ""]).pid;
  const job = { id: "resumed", workspaceRoot: cwd, sessionId: "owner", executor: "acp", pid,
    status: "running", startedAt: "2026-12-11T15:13:37.000Z", request: { executorCommand: "freehand" } };
  const seed = new JobRuntime();
  const owner = {};
  try {
    for (const id of ["first", job.id]) {
      writeJobFile(cwd, id, { ...job, id });
      await seed.register(owner, cwd, id);
      await seed.bind(owner, cwd, id, "thread");
      if (id === "first") {
        writeJobFile(cwd, id, { ...job, id, status: "completed", completedAt: job.startedAt });
        await seed.finish(cwd, id);
      }
    }
  } finally { await seed.close(); }
  const location = await resolveJobHistory(cwd, job.id);
  const lock = path.join(location.directory, "writer.lock");
  fs.writeFileSync(lock, JSON.stringify({ pid, nonce: "stale" }));
  const completedAt = "2026-12-11T15:16:37.000Z";
  const failed = { ...job, status: "failed", pid: null, errorMessage: "owner process exited", completedAt };
  const file = writeJobFile(cwd, job.id, failed);
  upsertJob(cwd, failed);

  const poll = () => observationThreads(stateDir, { sessionId: "owner", finishedAfter: Date.parse(completedAt) });
  assert.deepEqual(await poll(), []);
  assert.equal(fs.existsSync(lock), false);
  assert.equal(readJobFile(location.manifest).activeRoundId, null);
  const view = readJobFile(location.liveView), receipt = readJobFile(location.roundReceipt);
  assert.equal(view.status, "failed");
  assert.equal(view.endedAt, completedAt);
  assert.equal(view.activeRoundId, null);
  assert.equal(receipt.status, "failed");
  assert.equal(receipt.job.status, "failed");
  assert.equal(receipt.endedAt, completedAt);
  assert.deepEqual(await poll(), []);
  const { events } = await readHistory(cwd, job.id);
  assert.deepEqual(events.map(event => event.type), ["job.started", "job.failed"]);
  assert.equal(events.at(-1).payload.completedAt, completedAt);
  assert.equal(readJobFile(file).completedAt, completedAt);
  assert.equal(listJobs(cwd)[0].completedAt, completedAt);
});

test("pane listing and replay do not sweep unrelated workspace histories", async (t) => {
  const h = await setup(t);
  const entry = await h.put("codex-inline", "task-read", "read", 100);
  const unrelated = path.join(path.dirname(entry.stateDir), "unrelated", "job-history", "partial");
  fs.mkdirSync(unrelated, { recursive: true });
  fs.writeFileSync(path.join(unrelated, "manifest.json"), "{");
  for (const args of [["threads", "--json"], ["replay", entry.job.id, "--jsonl"]]) {
    const result = await h.cli(args, { CLAUDE_PLUGIN_DATA: path.dirname(path.dirname(entry.stateDir)) });
    assert.equal(result.code, 0, result.stdout + result.stderr);
  }
  assert.equal(fs.readFileSync(path.join(unrelated, "manifest.json"), "utf8"), "{");
});

test("observe falls back to HOME data root, pins history/result reads, and merges newest jobs", async (t) => {
  const h = await setup(t);
  const old = await h.put("codex-inline", "task-shared", "old", 100);
  const recent = await h.put("codex-market", "task-shared", "new", 200);
  await h.put("codex-inline", "task-only-inline", "inline", 100);
  const view = await h.cli(["view-path", "task-shared"]);
  assert.equal(view.code, 0, view.stderr);
  assert.equal(view.stdout.trim(), path.join(recent.stateDir, "job-history/task-shared/live-view.json"));
  const replay = await h.cli(["replay", "task-shared", "--jsonl"]);
  assert.equal(replay.code, 0, replay.stderr);
  assert.equal(JSON.parse(replay.stdout.split("\n")[0]).payload.message.text, "new");
  const follow = await h.cli(["follow", "task-shared"]);
  assert.equal(follow.code, 0, follow.stderr);
  assert.match(follow.stdout, /result-new/);
  assert.doesNotMatch(follow.stdout, /result-old/);
  const list = await h.cli(["list", "--json"]);
  assert.equal(list.code, 0, list.stderr);
  const jobs = JSON.parse(list.stdout).jobs;
  assert.deepEqual(jobs.map((job) => job.id).sort(), ["task-only-inline", "task-shared"]);
  assert.equal(jobs.find((job) => job.id === "task-shared").label, "new");
  const threads = await h.cli(["threads", "--json"]);
  assert.equal(threads.code, 0, threads.stderr);
  const thread = JSON.parse(threads.stdout).threads.find((entry) => entry.id === "task-shared");
  assert.equal(thread.label, "new");
  assert.equal(thread.viewPath, path.join(recent.stateDir, "job-history/task-shared/live-view.json"));
  const current = await h.cli(["view-path", "task-shared"], { CLAUDE_PLUGIN_DATA: path.dirname(path.dirname(old.stateDir)) });
  assert.equal(current.stdout.trim(), path.join(old.stateDir, "job-history/task-shared/live-view.json"));
  // The pane runs `reported` this way too; the watch keeps its record in the plugin's data.
  const record = terminalReportsPath(recent.stateDir, "s1");
  fs.mkdirSync(path.dirname(record), { recursive: true });
  fs.writeFileSync(record, JSON.stringify(["task-old"]));
  const reported = await h.cli(["reported", "--session", "s1", "--jobs", "task-shared"]);
  assert.equal(reported.code, 0, reported.stderr);
  assert.deepEqual(JSON.parse(reported.stdout), { recorded: true });
  assert.deepEqual(JSON.parse(fs.readFileSync(record, "utf8")).sort(), ["task-old", "task-shared"]);
  const missing = await h.cli(["view-path", "missing"]);
  assert.equal(missing.code, 1);
  assert.equal(missing.stderr.trim(), "UNKNOWN_JOB missing");
});

test("observe resolves history-only jobs across data roots", async (t) => {
  const h = await setup(t);
  const entry = await h.put("codex-inline", "task-history-only", "history-only", 100);
  h.keepHistoryOnly(entry);

  const list = await h.cli(["list", "--json"]);
  assert.equal(list.code, 0, list.stderr);
  assert.equal(JSON.parse(list.stdout).jobs.some((job) => job.id === entry.job.id), true);
  const threads = await h.cli(["threads", "--json"]);
  assert.equal(threads.code, 0, threads.stderr);
  assert.equal(JSON.parse(threads.stdout).threads.find((thread) => thread.id === entry.job.id).layout, "legacy");

  // A job whose owner is killed never writes its terminal status to the view,
  // so the row stayed "running" for the rest of the session.
  const viewFile = path.join(entry.stateDir, "job-history", entry.job.id, "live-view.json");
  fs.writeFileSync(viewFile, `${JSON.stringify({ ...JSON.parse(fs.readFileSync(viewFile, "utf8")), status: "running" })}\n`);
  const stale = await h.cli(["threads", "--json"]);
  const row = JSON.parse(stale.stdout).threads.find((thread) => thread.id === entry.job.id);
  assert.equal(row.status, "completed");
  assert.equal(row.activeRoundId, null);

  const view = await h.cli(["view-path", entry.job.id]);
  assert.equal(view.code, 0, view.stderr);
  assert.equal(view.stdout.trim(), path.join(entry.stateDir, "job-history", entry.job.id, "live-view.json"));

  const replay = await h.cli(["replay", entry.job.id, "--jsonl"]);
  assert.equal(replay.code, 0, replay.stderr);
  assert.equal(JSON.parse(replay.stdout.split("\n")[0]).payload.message.text, "history-only");

  const follow = await h.cli(["follow", entry.job.id]);
  assert.equal(follow.code, 0, follow.stderr);
  assert.match(follow.stdout, /result-history-only/);
});

test("observe prefers a retained job record over newer history-only data", async (t) => {
  const h = await setup(t);
  const history = await h.put("codex-inline", "task-priority", "history", 300);
  h.keepHistoryOnly(history, 300);
  const recorded = await h.put("codex-market", "task-priority", "recorded", 100);

  const view = await h.cli(["view-path", "task-priority"]);
  assert.equal(view.code, 0, view.stderr);
  assert.equal(view.stdout.trim(), path.join(recorded.stateDir, "job-history/task-priority/live-view.json"));

  const list = await h.cli(["list", "--json"]);
  assert.equal(list.code, 0, list.stderr);
  assert.equal(JSON.parse(list.stdout).jobs.find((job) => job.id === "task-priority").label, "recorded");
});

test("observe respects CLAUDE_CONFIG_DIR and uses the matched broker instead of inherited endpoint", async (t) => {
  const h = await setup(t, true);
  const { job, stateDir } = await h.put("codex-inline", "task-live", "live", 200, "running");
  const endpoint = createBrokerEndpoint(makeTempDir("cxo-path-"));
  fs.writeFileSync(path.join(stateDir, "broker.json"), JSON.stringify({ endpoint }));
  const sockets = new Set();
  const methods = [];
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    let buffer = "";
    socket.on("data", (data) => {
      buffer += data;
      let end;
      while ((end = buffer.indexOf("\n")) >= 0) {
        const message = JSON.parse(buffer.slice(0, end));
        buffer = buffer.slice(end + 1);
        methods.push(message.method);
        socket.write(`${JSON.stringify({ id: message.id, result: message.method === "initialize" ? { observationVersion: 1 } : {} })}\n`);
      }
    });
  });
  await new Promise((resolve) => server.listen(parseBrokerEndpoint(endpoint).path, resolve));
  t.after(async () => { for (const socket of sockets) socket.destroy(); await new Promise((resolve) => server.close(resolve)); });
  const output = await h.cli(["follow", job.id, "--max-seconds", "0.2"], { CODEX_COMPANION_APP_SERVER_ENDPOINT: "unix:/nonexistent/wrong-broker" });
  assert.equal(output.code, 0, output.stderr);
  assert.match(output.stdout, /TIMEOUT job=task-live/);
  assert.deepEqual(methods, ["initialize", "broker/observe-follow"]);
});

test("observe checks the temp-backed repo key after an explicit root misses", async (t) => {
  const h = await setup(t);
  const { stateDir } = await h.put("codex-inline", "task-temp", "temp", 100);
  const tempState = path.join(os.tmpdir(), "codex-companion", h.key);
  fs.mkdirSync(path.dirname(tempState), { recursive: true });
  fs.renameSync(stateDir, tempState);
  t.after(() => fs.rmSync(tempState, { recursive: true, force: true }));
  const result = await h.cli(["view-path", "task-temp"], { CLAUDE_PLUGIN_DATA: path.join(h.config, "missing-data") });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout.trim(), path.join(tempState, "job-history/task-temp/live-view.json"));
});
