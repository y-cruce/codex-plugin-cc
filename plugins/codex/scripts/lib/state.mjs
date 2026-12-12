import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { resolveWorkspaceRoot } from "./workspace.mjs";
import { indexSessionTask } from "./session-task-index.mjs";
import { jobForPersistence } from "./persisted-result.mjs";
import { liveJob, pruneThreadRecords } from "./thread-record-retention.mjs";

const STATE_VERSION = 1;
const observedDataDir = new AsyncLocalStorage();
const FALLBACK_STATE_ROOT_DIR = path.join(os.tmpdir(), "codex-companion");
const STATE_FILE_NAME = "state.json";
const JOBS_DIR_NAME = "jobs";
const MAX_JOBS = 150;
const LOCK_WAIT = new Int32Array(new SharedArrayBuffer(4));

function nowIso() {
  return new Date().toISOString();
}

function defaultState() {
  return {
    version: STATE_VERSION,
    config: {
      stopReviewGate: false
    },
    jobs: []
  };
}

export function pluginDataRoot() {
  return process.env.CLAUDE_PLUGIN_DATA || observedDataDir.getStore();
}

// The pane can discover an installed store without CLAUDE_PLUGIN_DATA. Keep
// the job, state index and history in that store for this observation only.
export function withObservedStore(stateDir, observe) {
  const root = path.dirname(stateDir);
  if (pluginDataRoot() || path.basename(root) !== "state") return observe();
  return observedDataDir.run(path.dirname(root), observe);
}

export function resolveStateDir(cwd) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  return resolveStateDirAtWorkspaceRoot(workspaceRoot);
}

// Callers that already found the root on disk need not start Git to read config.
export function resolveStateDirAtWorkspaceRoot(workspaceRoot) {
  let canonicalWorkspaceRoot = workspaceRoot;
  try {
    canonicalWorkspaceRoot = fs.realpathSync.native(workspaceRoot);
  } catch {
    canonicalWorkspaceRoot = workspaceRoot;
  }

  const slugSource = path.basename(workspaceRoot) || "workspace";
  const slug = slugSource.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "workspace";
  const hash = createHash("sha256").update(canonicalWorkspaceRoot).digest("hex").slice(0, 16);
  const pluginDataDir = pluginDataRoot();
  const stateRoot = pluginDataDir ? path.join(pluginDataDir, "state") : FALLBACK_STATE_ROOT_DIR;
  return path.join(stateRoot, `${slug}-${hash}`);
}

export function resolveStateFile(cwd) {
  return path.join(resolveStateDir(cwd), STATE_FILE_NAME);
}

export function resolveJobsDir(cwd) {
  return path.join(resolveStateDir(cwd), JOBS_DIR_NAME);
}

export function ensureStateDir(cwd) {
  fs.mkdirSync(resolveJobsDir(cwd), { recursive: true });
}

export function loadState(cwd) {
  const stateFile = resolveStateFile(cwd);
  if (!fs.existsSync(stateFile)) {
    return defaultState();
  }

  try {
    const parsed = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    return {
      ...defaultState(),
      ...parsed,
      config: {
        ...defaultState().config,
        ...(parsed.config ?? {})
      },
      jobs: Array.isArray(parsed.jobs) ? parsed.jobs : []
    };
  } catch {
    return defaultState();
  }
}

function pruneJobs(jobs) {
  const sorted = [...jobs].sort((left, right) => String(right.updatedAt ?? "").localeCompare(String(left.updatedAt ?? "")));
  const retained = new Set(sorted.filter(liveJob));
  for (const job of sorted) {
    if (retained.size >= MAX_JOBS) break;
    retained.add(job);
  }
  return sorted.filter((job) => retained.has(job));
}

function removeFileIfExists(filePath) {
  if (filePath && fs.existsSync(filePath)) {
    fs.unlinkSync(filePath);
  }
}

function withStateLock(cwd, action) {
  ensureStateDir(cwd);
  const lockFile = path.join(resolveStateDir(cwd), "state.lock");
  const deadline = Date.now() + 30000;
  let fd;
  while (fd === undefined) {
    try {
      fd = fs.openSync(lockFile, "wx");
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      try {
        const stat = fs.statSync(lockFile);
        const owner = Number(fs.readFileSync(lockFile, "utf8"));
        // PID publication is synchronous; allow a fresh empty lock to finish it.
        if (owner === 0 && stat.size === 0 && Date.now() - stat.mtimeMs > 1000) {
          const current = fs.statSync(lockFile);
          if (current.dev === stat.dev && current.ino === stat.ino && current.mtimeMs === stat.mtimeMs &&
              fs.readFileSync(lockFile, "utf8") === "") {
            fs.unlinkSync(lockFile);
            continue;
          }
        }
        if (Number.isSafeInteger(owner) && owner > 0) {
          try {
            process.kill(owner, 0);
          } catch (ownerError) {
            if (ownerError.code === "ESRCH" && Number(fs.readFileSync(lockFile, "utf8")) === owner) {
              fs.unlinkSync(lockFile);
              continue;
            }
          }
        }
      } catch (readError) {
        if (readError.code !== "ENOENT") throw readError;
      }
      if (Date.now() >= deadline) throw new Error(`Timed out waiting for job state lock: ${lockFile}`);
      Atomics.wait(LOCK_WAIT, 0, 0, 10);
    }
  }
  try {
    fs.writeFileSync(fd, `${process.pid}\n`);
    return action();
  } finally {
    fs.closeSync(fd);
    fs.unlinkSync(lockFile);
  }
}

function writeState(cwd, state) {
  const previousJobs = loadState(cwd).jobs;
  ensureStateDir(cwd);
  const nextJobs = pruneJobs(state.jobs ?? []);
  const nextState = {
    version: STATE_VERSION,
    config: {
      ...defaultState().config,
      ...(state.config ?? {})
    },
    jobs: nextJobs
  };

  const retainedIds = new Set(nextJobs.map((job) => job.id));
  for (const job of previousJobs) {
    if (retainedIds.has(job.id)) {
      continue;
    }
    removeJobFile(resolveJobFile(cwd, job.id));
    removeFileIfExists(job.logFile);
    removeFileIfExists(job.reportFile);
  }

  const stateFile = resolveStateFile(cwd);
  const temporaryFile = `${stateFile}.${process.pid}.tmp`;
  fs.writeFileSync(temporaryFile, `${JSON.stringify(nextState, null, 2)}\n`, "utf8");
  fs.renameSync(temporaryFile, stateFile);
  if (previousJobs.some((job) => !retainedIds.has(job.id))) {
    pruneThreadRecords(resolveStateDir(cwd), { keptJobs: nextJobs });
  }
  return nextState;
}

export function saveState(cwd, state) {
  return withStateLock(cwd, () => writeState(cwd, state));
}

export function updateState(cwd, mutate) {
  return withStateLock(cwd, () => {
    const state = loadState(cwd);
    mutate(state);
    return writeState(cwd, state);
  });
}

export function generateJobId(prefix = "job") {
  const random = Math.random().toString(36).slice(2, 8);
  return `${prefix}-${Date.now().toString(36)}-${random}`;
}

export function upsertJob(cwd, jobPatch) {
  return updateState(cwd, (state) => {
    const timestamp = nowIso();
    const existingIndex = state.jobs.findIndex((job) => job.id === jobPatch.id);
    if (existingIndex === -1) {
      state.jobs.unshift({
        createdAt: timestamp,
        updatedAt: timestamp,
        ...jobPatch
      });
      return;
    }
    state.jobs[existingIndex] = {
      ...state.jobs[existingIndex],
      ...jobPatch,
      updatedAt: timestamp
    };
  });
}

export function listJobs(cwd) {
  return loadState(cwd).jobs;
}

export function setConfig(cwd, key, value) {
  return updateState(cwd, (state) => {
    state.config = {
      ...state.config,
      [key]: value
    };
  });
}

export function getConfig(cwd) {
  return loadState(cwd).config;
}

export function writeJobFile(cwd, jobId, payload) {
  payload = jobForPersistence(payload);
  ensureStateDir(cwd);
  const jobFile = resolveJobFile(cwd, jobId);
  const temporaryFile = `${jobFile}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporaryFile, `${JSON.stringify(payload)}\n`, "utf8");
    fs.renameSync(temporaryFile, jobFile);
    indexSessionTask(path.dirname(path.dirname(jobFile)), { ...payload, id: jobId });
  } finally {
    if (fs.existsSync(temporaryFile)) fs.unlinkSync(temporaryFile);
  }
  return jobFile;
}

export function readJobFile(jobFile) {
  return JSON.parse(fs.readFileSync(jobFile, "utf8"));
}

function removeJobFile(jobFile) {
  if (fs.existsSync(jobFile)) {
    fs.unlinkSync(jobFile);
  }
}

export function resolveJobLogFile(cwd, jobId) {
  ensureStateDir(cwd);
  return path.join(resolveJobsDir(cwd), `${jobId}.log`);
}

export function resolveJobReportFile(cwd, jobId) {
  ensureStateDir(cwd);
  return path.join(resolveJobsDir(cwd), `${jobId}.review.md`);
}

export function resolveJobFile(cwd, jobId) {
  ensureStateDir(cwd);
  return path.join(resolveJobsDir(cwd), `${jobId}.json`);
}
