import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { AcpExecutorJobPort, openAcpExecutorJob } from "../plugins/codex/scripts/lib/executors/acp-driver.mjs";
import { AcpEventAdapter } from "../plugins/codex/scripts/lib/executors/acp-event-adapter.mjs";
import { resolveJobHistory } from "../plugins/codex/scripts/lib/history-resolver.mjs";
import { listJobs, upsertJob, writeJobFile } from "../plugins/codex/scripts/lib/state.mjs";
import { createJobRecord, runTrackedJob } from "../plugins/codex/scripts/lib/tracked-jobs.mjs";
import { BROKER_READY_MS, isolateTestEnvironment, makeTempDir, run } from "./helpers.mjs";
import { createFakeAcpProcess } from "./fake-acp-agent.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const AGENT = path.join(ROOT, "tests/fake-acp-agent.mjs");
const SCRIPT = path.join(ROOT, "plugins/codex/scripts/codex-companion.mjs");

async function waitFor(predicate, timeoutMs = BROKER_READY_MS) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("Timed out waiting for ACP state");
}

async function setupPort(t, id = "acp-job", options = {}) {
  isolateTestEnvironment(t);
  const cwd = fs.realpathSync(makeTempDir());
  const job = { id, executor: "acp", workspaceRoot: cwd, status: "running", title: "ACP test",
    createdAt: new Date().toISOString(), startedAt: new Date().toISOString(), pid: process.pid };
  writeJobFile(cwd, id, job);
  upsertJob(cwd, job);
  const port = await openAcpExecutorJob({ cwd, job, command: process.execPath, args: [AGENT], env: options.env,
    modelId: options.modelId, effortId: options.effortId, onProgress: options.onProgress });
  t.after(() => port.close());
  const events = [];
  const pump = (async () => { for await (const event of port.events()) events.push(event); })();
  t.after(() => pump);
  const session = await port.startSession({ cwd, additionalDirectories: [], mcpServers: [], modeId: "default",
    modelId: options.modelId, effortId: options.effortId });
  return { cwd, job, port, events, session };
}

function readRecording(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse);
}

test("ACP model selection sends session/set_config_option with the exact select shape", async (t) => {
  const recording = path.join(makeTempDir(), "acp-recording.jsonl");
  const h = await setupPort(t, "acp-model", { modelId: "efficient", env: { ...process.env, ACP_FAKE_RECORDING: recording } });
  const request = readRecording(recording).find((entry) => entry.method === "session/set_config_option");
  assert.deepEqual(request.params, { sessionId: h.session.sessionId, configId: "model", value: "efficient" });
  assert.equal(h.session.configOptions.find((option) => option.id === "model").currentValue, "efficient");
});

function recordingPort(configOptions, options = {}) {
  const requests = [];
  const progress = [];
  const port = new AcpExecutorJobPort({ cwd: ROOT, job: { id: "config-test" }, ...options,
    onProgress: (update) => progress.push(update) });
  port.connection = { setSessionConfigOption: async (params) => {
    requests.push({ method: "session/set_config_option", params });
    configOptions = configOptions.map((option) => ({ ...option,
      currentValue: option.id === params.configId ? params.value : option.currentValue }));
    return { configOptions };
  } };
  return { port, requests, progress, response: { configOptions } };
}

test("new Antigravity sessions follow settings.json by default, apply effort defaults on explicit models, honor overrides and preserve resumed sessions", async () => {
  const home = makeTempDir();
  for (const row of [
    { agent: "antigravity-acp", model: "gemini-3.8-flash", effort: "low", effortId: null, requests: 0 },
    { agent: "Antigravity ACP Server", model: "gemini-3.8-flash", effort: "low", effortId: null, requests: 0 },
    { agent: "Antigravity ACP Server", overrides: { effortId: "high" }, model: "gemini-3.8-flash", effort: "high", requests: 1 },
    { agent: "Antigravity ACP Server", overrides: { modelId: "gemini-pro-orchestrator-neon" }, model: "gemini-pro-orchestrator-neon", effort: null, requests: 1 },
    { agent: "Antigravity ACP Server", overrides: { modelId: "gemini-4-neon" }, model: "gemini-4-neon", effort: "high" },
    { agent: "Antigravity ACP Server", overrides: { modelId: "gemini-4-neon", effortId: "medium" }, model: "gemini-4-neon", effort: "medium" },
    { agent: "antigravity-acp", env: "gemini-4-neon", model: "gemini-4-neon", effort: "high" },
    { agent: "antigravity-acp", overrides: { modelId: "gemini-4-neon" }, model: "gemini-4-neon", effort: "high" },
    { agent: "antigravity-acp", request: { modelId: "gemini-4-neon" }, model: "gemini-4-neon", effort: "high" },
    { agent: "antigravity-acp", overrides: { modelId: "gemini-3.8-flash", effortId: "low" }, model: "gemini-3.8-flash", effort: "low" },
    { agent: "antigravity-acp", resume: true, model: "gemini-3.8-flash", effort: "low", effortId: null, requests: 0 },
    { agent: "other-acp", model: "gemini-3.8-flash", effort: "low", effortId: null, requests: 0 }
  ]) {
    const effortOption = row.agent === "Antigravity ACP Server" ? "thought_level" : "thinking_level";
    const h = recordingPort([
      { type: "select", id: "model", currentValue: "gemini-3.8-flash",
        options: ["gemini-4-neon", "gemini-pro-orchestrator-neon", "gemini-3.8-flash"].map(value => ({ value })) },
      { type: "select", id: effortOption, currentValue: "low",
        options: ["low", "medium", "high"].map(value => ({ value })) }
    ], { env: { HOME: home }, ...row.overrides });
    h.port.initializeResponse = { agentInfo: { name: row.agent } };
    const setOption = h.port.connection.setSessionConfigOption;
    h.port.connection.setSessionConfigOption = async (params) => {
      const result = await setOption(params);
      return params.value === "gemini-pro-orchestrator-neon"
        ? { configOptions: result.configOptions.filter(option => option.id !== effortOption) } : result;
    };
    h.port.connection.newSession = async () => ({ sessionId: "session-1", ...h.response });
    h.port.connection.resumeSession = async () => h.response;
    h.port.sessionResult = async (sessionId, response) => ({ sessionId, configOptions: response.configOptions });
    if (row.env) process.env.CODEX_COMPANION_ANTIGRAVITY_MODEL = row.env;
    else delete process.env.CODEX_COMPANION_ANTIGRAVITY_MODEL;
    const result = row.resume ? await h.port.resumeSession({ sessionId: "session-1" }) : await h.port.startSession(row.request ?? {});
    delete process.env.CODEX_COMPANION_ANTIGRAVITY_MODEL;
    assert.equal(result.configOptions.find(option => option.id === "model").currentValue, row.model);
    assert.equal(result.configOptions.find(option => option.id === effortOption)?.currentValue ?? null, row.effort);
    assert.equal(result.effortId, "effortId" in row ? row.effortId : row.effort);
    assert.equal(h.requests.length, row.requests ?? 2);
    assert.equal(h.progress.length, 0);
  }
});

test("new cca sessions default effort to high, honor overrides, skip missing options and leave resume untouched unless given", async () => {
  for (const row of [
    { name: "default model", effort: "high", requests: 1 },
    { name: "explicit model", overrides: { modelId: "haiku" }, model: "haiku", effort: "high", requests: 2 },
    { name: "explicit effort override", overrides: { effortId: "low" }, effort: "low", requests: 1 },
    { name: "missing effort option", omitEffort: true, effort: null, requests: 0 },
    { name: "resume with restored effort", resume: true, overrides: { effortId: "max" }, effort: "max", requests: 1 },
    { name: "resume without effort", resume: true, effort: null, requests: 0 }
  ]) {
    const configOptions = [];
    if (!row.omitModel) {
      configOptions.push({
        type: "select", id: "model", category: "model", currentValue: "sonnet",
        options: [
          { value: "default", name: "Default (recommended)", description: "Sonnet" },
          { value: "sonnet", name: "deepseek-v4.1-flash-1017 (sonnet)", description: "Default model" },
          { value: "haiku", name: "deepseek-v4.1-flash-1017 (haiku)", description: "Fast model" },
          { value: "opus", name: "glm-5.4", description: "Opus alias" }
        ]
      });
    }
    if (!row.omitEffort) {
      configOptions.push({
        type: "select", id: "effort", category: "thought_level", currentValue: "default",
        options: ["default", "low", "medium", "high", "xhigh", "max"].map((value) => ({ value, name: value }))
      });
    }
    const h = recordingPort(configOptions, row.overrides);
    h.port.initializeResponse = { agentInfo: { name: "@agentclientprotocol/claude-agent-acp" } };
    h.port.connection.newSession = async () => ({ sessionId: "session-1", ...h.response });
    h.port.connection.resumeSession = async () => h.response;
    h.port.sessionResult = async (sessionId, response) => ({ sessionId, configOptions: response.configOptions });
    const result = row.resume ? await h.port.resumeSession({ sessionId: "session-1" }) : await h.port.startSession({});
    if (!row.omitModel) {
      assert.equal(result.configOptions.find((option) => option.id === "model").currentValue, row.model ?? "sonnet", row.name);
    }
    assert.equal(result.effortId, row.effort, row.name);
    const effortReq = h.requests.find((entry) => entry.params.configId === "effort");
    assert.equal(effortReq?.params.value ?? null, row.effort, row.name);
    assert.equal(h.requests.length, row.requests, row.name);
    assert.equal(h.progress.length, 0, row.name);
  }
});

test("ACP model selection keeps the agent default unless a model is named", async () => {
  for (const row of [
    { id: "default", expected: null },
    { id: "explicit", modelId: "efficient", expected: "efficient" }
  ]) {
    const values = ["dfmodel", "efficient", "performance"];
    const h = recordingPort([{ type: "select", id: "model", currentValue: values[0],
      options: values.map((value) => ({ value, name: value })) }], { modelId: row.modelId });
    await h.port.applyModel("session-1", h.response, h.port.modelId);
    const request = h.requests.find((entry) => entry.params.configId === "model");
    assert.equal(request?.params.value ?? null, row.expected, row.id);
    assert.equal(h.response.configOptions.find((option) => option.id === "model").currentValue, row.expected ?? values[0], row.id);
  }
});

test("ACP model selection fails visibly for unsupported config and invalid values", async (t) => {
  isolateTestEnvironment(t);
  const cwd = fs.realpathSync(makeTempDir());
  for (const row of [
    { id: "unsupported", model: "efficient", error: /ACP model selection failed for efficient/i },
    { id: "invalid", model: "missing-model", error: /ACP model missing-model is not available.*dfmodel.*efficient.*performance/i }
  ]) {
    const h = recordingPort([{ type: "select", id: "model", options: ["dfmodel", "efficient", "performance"].map((value) => ({ value })) }]);
    if (row.id === "unsupported") h.port.connection.setSessionConfigOption = async () => { throw new Error("unsupported method"); };
    const job = createJobRecord({ id: row.id, workspaceRoot: cwd, executor: "acp" });
    await assert.rejects(runTrackedJob(job, () => h.port.applyModel("session-1", h.response, row.model)), row.error);
    const stored = listJobs(cwd).find((item) => item.id === row.id);
    assert.equal(stored.status, "failed");
    assert.match(stored.errorMessage, row.error);
  }
});

test("CLI selects an explicit ACP model and a rejected model fails the job", (t) => {
  isolateTestEnvironment(t);
  for (const model of ["efficient", "missing-model"]) {
    const cwd = fs.realpathSync(makeTempDir());
    const recording = path.join(cwd, "requests.jsonl");
    const result = run(process.execPath, [SCRIPT, "task", "--cwd", cwd, "--executor", "acp", "--executor-command", process.execPath,
      "--executor-args", JSON.stringify([AGENT]), "--executor-model", model, "--json", "basic"],
      { cwd, env: { ...process.env, ACP_FAKE_RECORDING: recording } });
    const job = listJobs(cwd)[0];
    if (model === "efficient") {
      assert.equal(result.status, 0, result.stderr);
      assert.equal(job.executorModel, model);
      const request = readRecording(recording).find((entry) => entry.params?.configId === "model");
      assert.equal(request.params.value, model);
    } else {
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /ACP model missing-model is not available/i);
      assert.equal(job.status, "failed");
      assert.match(job.errorMessage, /ACP model missing-model is not available/i);
    }
  }
});

test("ACP reasoning effort uses the strongest compatible option exposed by the agent", async () => {
  for (const [suffix, options, expected] of [
    ["xhigh", "xhigh,max,high", "xhigh"],
    ["max", "max,low,none", "max"],
    ["high", "high,low,none", "high"]
  ]) {
    const h = recordingPort([{ type: "select", id: "reasoning_effort",
      options: options.split(",").map((value) => ({ value })) }]);
    await h.port.applyReasoningEffort("session-1", h.response, "xhigh");
    const request = h.requests.find((entry) => entry.params.configId === "reasoning_effort");
    assert.deepEqual(request.params, { sessionId: "session-1", configId: "reasoning_effort", value: expected }, suffix);
  }
});

test("ACP reasoning effort fails the task when session/set_config_option returns an error", (t) => {
  isolateTestEnvironment(t);
  const cwd = fs.realpathSync(makeTempDir());
  const result = run(process.execPath, [SCRIPT, "task", "--cwd", cwd, "--executor", "acp", "--executor-command", process.execPath,
    "--executor-args", JSON.stringify([AGENT]), "--executor-effort", "high", "--json", "basic"], { cwd,
    env: { ...process.env, ACP_FAKE_CONFIG_BEHAVIOR: "effort-error" } });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /ACP reasoning effort selection failed for high/i);
  const job = listJobs(cwd)[0];
  assert.equal(job.status, "failed");
  assert.match(job.errorMessage, /ACP reasoning effort selection failed for high/i);
});

test("ACP model and reasoning effort metadata follow flags and environment", (t) => {
  isolateTestEnvironment(t);
  for (const row of [
    { args: ["--executor-effort", "xhigh"], env: { CODEX_COMPANION_ACP_MODEL: "performance" }, effort: "max", requested: "xhigh" },
    { args: [], env: { CODEX_COMPANION_ACP_MODEL: "performance", CODEX_COMPANION_ACP_EFFORT: "high" }, effort: "high", requested: "high" },
    { args: ["--executor-effort", "xhigh"], env: { CODEX_COMPANION_ACP_MODEL: "performance", ACP_FAKE_CONFIG_BEHAVIOR: "no-effort" }, effort: undefined, requested: "xhigh" }
  ]) {
    const cwd = fs.realpathSync(makeTempDir());
    const recording = path.join(cwd, "acp-recording.jsonl");
    const result = run(process.execPath, [SCRIPT, "task", "--cwd", cwd, "--executor", "acp", "--executor-command", process.execPath,
      "--executor-args", JSON.stringify([AGENT]), ...row.args, "--json", "basic"], { cwd,
      env: { ...process.env, ACP_FAKE_RECORDING: recording, ...row.env } });
    assert.equal(result.status, 0, result.stderr);
    const requests = readRecording(recording);
    assert.equal(requests.find((entry) => entry.params?.configId === "model").params.value, "performance");
    const job = listJobs(cwd)[0];
    assert.equal(job.executorModel, "performance");
    assert.equal(job.executorEffort, row.effort);
    assert.equal(job.request.executorEffort, row.requested);
    if (row.effort === undefined) {
      assert.equal(requests.filter((entry) => entry.params?.configId === "reasoning_effort").length, 0);
      assert.equal(job.status, "completed");
      assert.match(fs.readFileSync(job.logFile, "utf8"), /does not expose reasoning_effort; keeping its default/i);
    } else if (row.effort !== row.requested) {
      assert.match(fs.readFileSync(job.logFile, "utf8"), /reasoning effort xhigh is unavailable; using max/i);
    }
  }
});

test("AcpEventAdapter normalizes agy 512K model context size and follows config_option_update", async () => {
  for (const [model, reported, expected] of [
    ["gemini-4-neon-high", 1048576, 524288],
    ["Gemini 4 Neon (High)", 1048576, 524288],
    ["gemini-4-carbon-high", 1048576, 524288],
    ["gemini-pro-orchestrator-neon", 1048576, 524288],
    ["gemini-3.8-flash-high", 1048576, 1048576],
    ["custom-200k-model", 200000, 200000],
  ]) {
    const events = [];
    const adapter = new AcpEventAdapter(async (event) => { events.push(event); }, { job: { id: "job-ctx" } });
    adapter.bindSession("session-1", model);
    await adapter.accept({ sessionId: "session-1", update: { sessionUpdate: "usage_update", used: 418105, size: reported } });
    assert.equal(events.at(-1).payload.usage.contextSize, expected, model);
  }
  const events = [];
  const adapter = new AcpEventAdapter(async (event) => { events.push(event); }, { job: { id: "job-ctx" } });
  adapter.bindSession("session-1", "gemini-3.8-flash-high");
  await adapter.accept({ sessionId: "session-1", update: { sessionUpdate: "config_option_update",
    configOptions: [{ type: "select", id: "model", currentValue: "gemini-4-neon-high" }] } });
  await adapter.accept({ sessionId: "session-1", update: { sessionUpdate: "usage_update", used: 418105, size: 1048576 } });
  assert.equal(events.at(-1).payload.usage.contextSize, 524288);
});

test("resumeSession falls back to session/load without leaking replay and preserves session/resume", async (t) => {
  isolateTestEnvironment(t);
  let configure = null;
  t.mock.method(childProcess, "spawn", (_command, _args, { env }) => createFakeAcpProcess(env, configure));
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  const cases = [
    { name: "loadSession only uses session/load and discards history replay", resume: false, load: true, expectedMethod: "session/load" },
    { name: "both resume and loadSession still prefer session/resume", resume: true, load: true, expectedMethod: "session/resume" },
    { name: "neither resume nor loadSession fails with UNSUPPORTED_CAPABILITY", resume: false, load: false, reject: true },
  ];

  for (const row of cases) {
    const cwd = fs.realpathSync(makeTempDir());
    const job = { id: `load-fallback-${row.name.split(" ")[0]}`, executor: "acp", workspaceRoot: cwd, status: "running" };
    writeJobFile(cwd, job.id, job);
    upsertJob(cwd, job);
    const calls = [];
    configure = (agent) => {
      agent.initialize = async () => ({
        protocolVersion: 1,
        agentInfo: { name: row.resume ? "resume-agent" : "freehand", version: "test" },
        agentCapabilities: {
          loadSession: row.load,
          ...(row.resume ? { sessionCapabilities: { resume: {} } } : {})
        },
        authMethods: []
      });
      agent.resumeSession = async (params) => {
        calls.push({ method: "session/resume", params });
        return {};
      };
      agent.loadSession = async (params) => {
        calls.push({ method: "session/load", params });
        await agent.update(params.sessionId, { sessionUpdate: "user_message_chunk", content: { type: "text", text: "old user" } });
        await agent.update(params.sessionId, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "old thought" } });
        await agent.update(params.sessionId, { sessionUpdate: "tool_call", toolCallId: "old-tool", title: "Old tool", kind: "execute", status: "in_progress" });
        await agent.update(params.sessionId, { sessionUpdate: "tool_call_update", toolCallId: "old-tool", status: "completed" });
        await agent.update(params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "OLD REPLAY ANSWER" } });
        return {};
      };
      agent.prompt = async (params) => {
        await agent.update(params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "FRESH REPLY" } });
        return { stopReason: "end_turn" };
      };
    };

    const port = await openAcpExecutorJob({ cwd, job, command: process.execPath, args: [AGENT] });
    const events = [];
    const pump = (async () => { for await (const event of port.events()) events.push(event); })();
    try {
      if (row.reject) {
        await assert.rejects(
          () => port.resumeSession({ sessionId: "sess-1", cwd, mcpServers: [] }),
          (error) => error.code === "UNSUPPORTED_CAPABILITY",
          row.name
        );
        assert.equal(calls.length, 0, row.name);
        continue;
      }
      await port.resumeSession({ sessionId: "sess-1", cwd, mcpServers: [] });
      assert.deepEqual(calls.map((entry) => entry.method), [row.expectedMethod], row.name);
      const turn = await port.startTurn({ sessionId: "sess-1", prompt: [{ type: "text", text: "next" }] });
      const terminal = await turn.done;
      assert.deepEqual(terminal.finalMessages.map((msg) => [msg.role, msg.text]), [["assistant", "FRESH REPLY"]], row.name);
      assert.equal(JSON.stringify(events).includes("OLD REPLAY"), false, row.name);
      assert.equal(JSON.stringify(events).includes("old-tool"), false, row.name);
    } finally {
      await port.close();
      await pump;
    }
  }
});

test("ACP session model flows from configOptions, models.currentModelId, and Freehand config.json into live-view.json", async (t) => {
  isolateTestEnvironment(t);
  let configure = null;
  t.mock.method(childProcess, "spawn", (_command, _args, { env }) => createFakeAcpProcess(env, configure));
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  const freehandHome = makeTempDir();
  fs.mkdirSync(path.join(freehandHome, "sessions", "fh-sess-1"), { recursive: true });
  fs.writeFileSync(path.join(freehandHome, "sessions", "fh-sess-1", "config.json"),
    JSON.stringify({ model: "codex/gpt-6.3-astra", reasoning_effort: "high" }), "utf8");

  const cases = [
    {
      name: "configOptions model on newSession (Antigravity)",
      agentName: "Antigravity ACP Server",
      response: {
        sessionId: "agy-sess-1",
        configOptions: [{ type: "select", id: "model", category: "model", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon" }] }],
        models: { currentModelId: "gemini-4-neon-high" }
      },
      expected: "gemini-4-neon"
    },
    {
      name: "models.currentModelId fallback when configOptions omits model",
      agentName: "pi-acp",
      response: { sessionId: "pi-sess-1", configOptions: [], models: { currentModelId: "google-ai-ultra/gemini-4-neon" } },
      expected: "google-ai-ultra/gemini-4-neon"
    },
    {
      name: "Freehand session/new falls back to sessions/<id>/config.json",
      agentName: "freehand",
      response: { sessionId: "fh-sess-1" },
      expected: "codex/gpt-6.3-astra"
    },
    {
      name: "Freehand session/load falls back to sessions/<id>/config.json",
      agentName: "freehand",
      resume: true,
      sessionId: "fh-sess-1",
      response: {},
      expected: "codex/gpt-6.3-astra"
    },
    {
      name: "Freehand without config.json stays null",
      agentName: "freehand",
      response: { sessionId: "fh-missing" },
      expected: null
    },
    {
      name: "unknown ACP agent without model stays null",
      agentName: "other-acp",
      response: { sessionId: "other-sess-1" },
      expected: null
    }
  ];

  for (const [index, row] of cases.entries()) {
    const cwd = fs.realpathSync(makeTempDir());
    const job = { id: `acp-model-${index}`, executor: "acp", workspaceRoot: cwd, status: "running",
      request: { executorModel: null, executorEffort: null } };
    writeJobFile(cwd, job.id, job);
    upsertJob(cwd, job);
    configure = (agent) => {
      agent.initialize = async () => ({
        protocolVersion: 1,
        agentInfo: { name: row.agentName, version: "test" },
        agentCapabilities: { loadSession: true },
        authMethods: []
      });
      agent.newSession = async () => row.response;
      agent.loadSession = async () => row.response;
    };

    const port = await openAcpExecutorJob({ cwd, job, command: process.execPath, args: [AGENT],
      env: { ...process.env, FREEHAND_HOME: freehandHome } });
    const pump = (async () => { for await (const _ of port.events()) {} })();
    try {
      const session = row.resume
        ? await port.resumeSession({ sessionId: row.sessionId, cwd, mcpServers: [] })
        : await port.startSession({ cwd, additionalDirectories: [], mcpServers: [] });
      assert.equal(session.modelId, row.expected, row.name);
    } finally {
      await port.close();
      await pump;
    }
    const location = await resolveJobHistory(cwd, job.id);
    const view = JSON.parse(fs.readFileSync(location.liveView, "utf8"));
    assert.equal(view.model, row.expected, row.name);
  }
});
