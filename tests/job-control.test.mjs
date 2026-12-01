import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";

import { handleResult } from "../plugins/codex/scripts/codex-companion.mjs";
import { createCanonicalEvent } from "../plugins/codex/scripts/lib/executor-events.mjs";
import { resolveResultJob } from "../plugins/codex/scripts/lib/job-control.mjs";
import { JobEventStore } from "../plugins/codex/scripts/lib/job-event-store.mjs";
import { upsertJob, writeJobFile } from "../plugins/codex/scripts/lib/state.mjs";
import { initGitRepo, isolateTestEnvironment, makeTempDir } from "./helpers.mjs";

beforeEach(isolateTestEnvironment);

function workspaceWithJobs(jobs) {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  for (const job of jobs) {
    writeJobFile(cwd, job.id, { workspaceRoot: cwd, ...job });
    upsertJob(cwd, job);
  }
  return cwd;
}

async function captureStdout(fn) {
  let out = "";
  const original = process.stdout.write;
  process.stdout.write = (chunk, encoding, callback) => {
    out += typeof chunk === "string" ? chunk : chunk.toString(typeof encoding === "string" ? encoding : "utf8");
    if (typeof encoding === "function") encoding();
    else if (typeof callback === "function") callback();
    return true;
  };
  try {
    await fn();
    return out;
  } finally {
    process.stdout.write = original;
  }
}

test("result resolves a running job and returns its latest completed assistant reply or empty notice with status summary", async () => {
  for (const { id, executor, replies, expectedText } of [
    { id: "task-running-codex", executor: "codex", replies: ["Earlier reply", "Latest completed reply"], expectedText: "Latest completed reply" },
    { id: "task-running-acp", executor: "acp", replies: [], expectedText: null }
  ]) {
    const cwd = workspaceWithJobs([{ id, executor, status: "running", label: id, pid: process.pid, startedAt: new Date().toISOString() }]);
    assert.equal(resolveResultJob(cwd, id).job.id, id);
    const store = new JobEventStore(cwd, id);
    await store.initialize({ job: { id, executor, status: "running" } });
    for (const [index, text] of replies.entries()) {
      store.append(createCanonicalEvent({
        job: { id }, executor, type: "message.completed",
        identity: { sessionId: "thr-1", turnId: "turn-1", messageId: `msg-${index}` },
        payload: { message: { messageId: `msg-${index}`, role: "assistant", content: [{ type: "text", text }], text } }
      }));
    }
    store.append(createCanonicalEvent({
      job: { id }, executor, type: "message.completed",
      agent: { id: "sub-1", path: "Explore" },
      identity: { sessionId: "thr-1", turnId: "turn-1", messageId: "sub-msg", agentId: "sub-1" },
      payload: { message: { messageId: "sub-msg", role: "assistant", content: [{ type: "text", text: "Subagent text" }], text: "Subagent text" } }
    }));
    await store.close();

    const textOut = await captureStdout(() => handleResult([id, "--cwd", cwd]));
    assert.match(textOut, /本轮进行中/);
    assert.match(textOut, new RegExp(`${id} \\[${id}\\] running`));
    if (expectedText) {
      assert.ok(textOut.includes(expectedText));
      assert.ok(!textOut.includes("Subagent text"));
    } else {
      assert.match(textOut, /尚无已完成的回复/);
    }

    const jsonOut = JSON.parse(await captureStdout(() => handleResult([id, "--cwd", cwd, "--json"])));
    assert.equal(jsonOut.inProgress, true);
    assert.equal(jsonOut.latestAssistantMessage?.text ?? null, expectedText);
  }
});

test("result still reports a missing job as not found", () => {
  const cwd = workspaceWithJobs([]);

  assert.throws(() => resolveResultJob(cwd, "task-missing"), /No (?:finished )?job found for "task-missing"/);
});

test("result still rejects an ambiguous job reference", () => {
  const cwd = workspaceWithJobs([
    { id: "task-shared-one", status: "completed" },
    { id: "task-shared-two", status: "completed" }
  ]);

  assert.throws(() => resolveResultJob(cwd, "task-shared"), /Job reference "task-shared" is ambiguous/);
});
