import { questionStatusLine } from "./job-event-model.mjs";
function severityRank(severity) {
  switch (severity) {
    case "critical":
      return 0;
    case "high":
      return 1;
    case "medium":
      return 2;
    default:
      return 3;
  }
}

function formatLineRange(finding) {
  if (!finding.line_start) {
    return "";
  }
  if (!finding.line_end || finding.line_end === finding.line_start) {
    return `:${finding.line_start}`;
  }
  return `:${finding.line_start}-${finding.line_end}`;
}

function validateReviewResultShape(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return "Expected a top-level JSON object.";
  }
  if (typeof data.verdict !== "string" || !data.verdict.trim()) {
    return "Missing string `verdict`.";
  }
  if (typeof data.summary !== "string" || !data.summary.trim()) {
    return "Missing string `summary`.";
  }
  if (!Array.isArray(data.findings)) {
    return "Missing array `findings`.";
  }
  if (!Array.isArray(data.next_steps)) {
    return "Missing array `next_steps`.";
  }
  return null;
}

function normalizeReviewFinding(finding, index) {
  const source = finding && typeof finding === "object" && !Array.isArray(finding) ? finding : {};
  const lineStart = Number.isInteger(source.line_start) && source.line_start > 0 ? source.line_start : null;
  const lineEnd =
    Number.isInteger(source.line_end) && source.line_end > 0 && (!lineStart || source.line_end >= lineStart)
      ? source.line_end
      : lineStart;

  return {
    severity: typeof source.severity === "string" && source.severity.trim() ? source.severity.trim() : "low",
    title: typeof source.title === "string" && source.title.trim() ? source.title.trim() : `Finding ${index + 1}`,
    body: typeof source.body === "string" && source.body.trim() ? source.body.trim() : "No details provided.",
    file: typeof source.file === "string" && source.file.trim() ? source.file.trim() : "unknown",
    line_start: lineStart,
    line_end: lineEnd,
    recommendation: typeof source.recommendation === "string" ? source.recommendation.trim() : ""
  };
}

function normalizeReviewResultData(data) {
  return {
    verdict: data.verdict.trim(),
    summary: data.summary.trim(),
    findings: data.findings.map((finding, index) => normalizeReviewFinding(finding, index)),
    next_steps: data.next_steps
      .filter((step) => typeof step === "string" && step.trim())
      .map((step) => step.trim())
  };
}

function isStructuredReviewStoredResult(storedJob) {
  const result = storedJob?.result;
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    return false;
  }
  return (
    Object.prototype.hasOwnProperty.call(result, "result") ||
    Object.prototype.hasOwnProperty.call(result, "parseError")
  );
}

function formatJobId(job) {
  return `${job.id}${job.label ? ` [${job.label.replace(/[\r\n]+/g, " ")}]` : ""}`;
}

function formatJobLine(job) {
  const parts = [formatJobId(job), `${job.status || "unknown"}`];
  if (job.kindLabel) {
    parts.push(job.kindLabel);
  }
  if (job.title) {
    parts.push(job.title);
  }
  if (job.otherSession) {
    parts.push("other session");
  }
  return parts.join(" | ");
}

function escapeMarkdownCell(value) {
  return String(value ?? "")
    .replace(/\|/g, "\\|")
    .replace(/\r?\n/g, " ")
    .trim();
}

function isCodexJob(job) {
  return (job?.executor ?? job?.request?.executor ?? "codex") === "codex";
}

// Only a Codex thread can be resumed with the codex CLI, and only Codex runs in
// a sandbox; another executor's footer must not claim either.
function formatSessionFooter(job, sessionId, indent = "") {
  if (!sessionId) return [];
  if (!isCodexJob(job)) {
    return [`${indent}Session ID: ${sessionId}`];
  }
  return [`${indent}Codex session ID: ${sessionId}`, `${indent}Resume in Codex: codex resume ${sessionId}`];
}

function formatCodexResumeCommand(job) {
  if (!job?.threadId || !isCodexJob(job)) {
    return null;
  }
  return `codex resume ${job.threadId}`;
}

function appendActiveJobsTable(lines, jobs) {
  lines.push("Active jobs:");
  lines.push("| Job | Kind | Status | Phase | Elapsed | Codex Session ID | Summary | Actions |");
  lines.push("| --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const job of jobs) {
    const actions = [`/codex:status ${job.id}`];
    if (job.status === "queued" || job.status === "running") {
      actions.push(`/codex:cancel ${job.id}`);
    }
    lines.push(
      `| ${escapeMarkdownCell(formatJobId(job))} | ${escapeMarkdownCell(job.kindLabel)} | ${escapeMarkdownCell(job.status)} | ${escapeMarkdownCell(job.phase ?? "")} | ${escapeMarkdownCell(job.elapsed ?? "")} | ${escapeMarkdownCell(job.threadId ?? "")} | ${escapeMarkdownCell(job.summary ?? "")} | ${actions.map((action) => `\`${action}\``).join("<br>")} |`
    );
  }
}

function formatSandboxDetails(job) {
  if (job && !isCodexJob(job)) {
    const mode = job.executorMode ?? job.request?.executorMode;
    return mode ? `Mode: ${mode}` : "";
  }
  const sandbox = job?.sandbox ?? job?.request?.sandbox;
  if (!sandbox) return "";
  const network = sandbox === "danger-full-access" ||
    (sandbox === "workspace-write" && (job.network ?? job.request?.network));
  return `Sandbox: ${sandbox} (network: ${network ? "enabled" : "disabled"})`;
}

function pushJobDetails(lines, job, options = {}) {
  lines.push(`- ${formatJobLine(job)}`);
  if (job.summary) {
    lines.push(`  Summary: ${job.summary}`);
  }
  if (job.phase) {
    lines.push(`  Phase: ${job.phase}`);
  }
  if (job.errorMessage) lines.push(`  Error: ${job.errorMessage}`);
  if (options.showRecord && job.recordId) lines.push(`  Record: ${job.recordId}`);
  if (options.showRecord && job.activeRoundId) lines.push(`  Active job: ${job.activeRoundId}`);
  const sandboxDetails = formatSandboxDetails(job);
  if (sandboxDetails) lines.push(`  ${sandboxDetails}`);
  if (job.status === "running") {
    lines.push(`  Owner: ${job.ownerAlive === true ? "alive" : job.ownerAlive === false ? "exited" : "unknown"}`);
    if (job.progressAgeMinutes != null) lines.push(`  Last progress: ${job.progressAgeMinutes}m ago`);
  }
  if (options.showElapsed && job.elapsed) {
    lines.push(`  Elapsed: ${job.elapsed}`);
  }
  if (options.showDuration && job.duration) {
    lines.push(`  Duration: ${job.duration}`);
  }
  lines.push(...formatSessionFooter(job, job.threadId, "  "));
  if (job.logFile && options.showLog) {
    lines.push(`  Log: ${job.logFile}`);
  }
  if ((job.status === "queued" || job.status === "running") && options.showCancelHint) {
    lines.push(`  Cancel: /codex:cancel ${job.id}`);
  }
  if (job.status !== "queued" && job.status !== "running" && options.showResultHint) {
    lines.push(`  Result: /codex:result ${job.id}`);
  }
  if (job.status !== "queued" && job.status !== "running" && job.jobClass === "task" && job.write && options.showReviewHint) {
    lines.push("  Review changes: /codex:review --wait");
    lines.push("  Stricter review: /codex:adversarial-review --wait");
  }
  if (job.status === "running" && job.swarm) {
    lines.push(...swarmSummaryLines(job.swarm, "  "));
  }
  if (job.progressPreview?.length) {
    lines.push("  Progress:");
    for (const line of job.progressPreview) {
      lines.push(`    ${line}`);
    }
  }
}

function appendReasoningSection(lines, reasoningSummary) {
  if (!Array.isArray(reasoningSummary) || reasoningSummary.length === 0) {
    return;
  }

  lines.push("", "Reasoning:");
  for (const section of reasoningSummary) {
    lines.push(`- ${section}`);
  }
}

export function renderSetupReport(report) {
  const lines = [
    "# Codex Setup",
    "",
    `Status: ${report.ready ? "ready" : "needs attention"}`,
    "",
    "Checks:",
    `- node: ${report.node.detail}`,
    `- npm: ${report.npm.detail}`,
    `- codex: ${report.codex.detail}`,
    `- auth: ${report.auth.detail}`,
    `- session runtime: ${report.sessionRuntime.label}`,
    `- review gate: ${report.reviewGateEnabled ? "enabled" : "disabled"}`,
    ""
  ];

  if (report.actionsTaken.length > 0) {
    lines.push("Actions taken:");
    for (const action of report.actionsTaken) {
      lines.push(`- ${action}`);
    }
    lines.push("");
  }

  if (report.nextSteps.length > 0) {
    lines.push("Next steps:");
    for (const step of report.nextSteps) {
      lines.push(`- ${step}`);
    }
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

export function renderReviewResult(parsedResult, meta) {
  if (!parsedResult.parsed) {
    const lines = [
      `# Codex ${meta.reviewLabel}`,
      "",
      "Codex did not return valid structured JSON.",
      "",
      `- Parse error: ${parsedResult.parseError}`
    ];

    if (parsedResult.rawOutput) {
      lines.push("", "Raw final message:", "", "```text", parsedResult.rawOutput, "```");
    }

    appendReasoningSection(lines, meta.reasoningSummary ?? parsedResult.reasoningSummary);

    return `${lines.join("\n").trimEnd()}\n`;
  }

  const validationError = validateReviewResultShape(parsedResult.parsed);
  if (validationError) {
    const lines = [
      `# Codex ${meta.reviewLabel}`,
      "",
      `Target: ${meta.targetLabel}`,
      "Codex returned JSON with an unexpected review shape.",
      "",
      `- Validation error: ${validationError}`
    ];

    if (parsedResult.rawOutput) {
      lines.push("", "Raw final message:", "", "```text", parsedResult.rawOutput, "```");
    }

    appendReasoningSection(lines, meta.reasoningSummary ?? parsedResult.reasoningSummary);

    return `${lines.join("\n").trimEnd()}\n`;
  }

  const data = normalizeReviewResultData(parsedResult.parsed);
  const findings = [...data.findings].sort((left, right) => severityRank(left.severity) - severityRank(right.severity));
  const lines = [
    `# Codex ${meta.reviewLabel}`,
    "",
    `Target: ${meta.targetLabel}`,
    `Verdict: ${data.verdict}`,
    "",
    data.summary,
    ""
  ];

  if (findings.length === 0) {
    lines.push("No material findings.");
  } else {
    lines.push("Findings:");
    for (const finding of findings) {
      const lineSuffix = formatLineRange(finding);
      lines.push(`- [${finding.severity}] ${finding.title} (${finding.file}${lineSuffix})`);
      lines.push(`  ${finding.body}`);
      if (finding.recommendation) {
        lines.push(`  Recommendation: ${finding.recommendation}`);
      }
    }
  }

  if (data.next_steps.length > 0) {
    lines.push("", "Next steps:");
    for (const step of data.next_steps) {
      lines.push(`- ${step}`);
    }
  }

  appendReasoningSection(lines, meta.reasoningSummary);

  return `${lines.join("\n").trimEnd()}\n`;
}

export function renderNativeReviewResult(result, meta) {
  const stdout = result.stdout.trim();
  const stderr = result.stderr.trim();
  const lines = [
    `# Codex ${meta.reviewLabel}`,
    "",
    `Target: ${meta.targetLabel}`,
    ""
  ];

  if (stdout) {
    lines.push(stdout);
  } else if (result.status === 0) {
    lines.push("Codex review completed without any stdout output.");
  } else {
    lines.push("Codex review failed.");
  }

  if (stderr) {
    lines.push("", "stderr:", "", "```text", stderr, "```");
  }

  appendReasoningSection(lines, meta.reasoningSummary);

  return `${lines.join("\n").trimEnd()}\n`;
}

export function renderTaskResult(parsedResult, meta) {
  const rawOutput = typeof parsedResult?.rawOutput === "string" ? parsedResult.rawOutput : "";
  if (rawOutput) {
    return rawOutput.endsWith("\n") ? rawOutput : `${rawOutput}\n`;
  }

  const message = String(parsedResult?.failureMessage ?? "").trim() || "Codex did not return a final message.";
  return `${message}\n`;
}

export function renderStatusReport(report) {
  if (report.threads) {
    const running = report.threads.filter((job) => job.status === "queued" || job.status === "running");
    const finished = report.threads.filter((job) => job.status !== "queued" && job.status !== "running");
    report = { ...report, running, latestFinished: finished[0] ?? null, recent: finished.slice(1) };
  }
  const lines = [
    "# Codex Status",
    "",
    `Session runtime: ${report.sessionRuntime.label}`,
    `Review gate: ${report.config.stopReviewGate ? "enabled" : "disabled"}`,
    ""
  ];

  if (report.running.length > 0) {
    appendActiveJobsTable(lines, report.running);
    lines.push("");
    lines.push("Live details:");
    for (const job of report.running) {
      pushJobDetails(lines, job, {
        showElapsed: true,
        showLog: true
      });
    }
    lines.push("");
  }

  if (report.latestFinished) {
    lines.push("Latest finished:");
    pushJobDetails(lines, report.latestFinished, {
      showDuration: true,
      showLog: report.latestFinished.status === "failed"
    });
    lines.push("");
  }

  if (report.recent.length > 0) {
    lines.push("Recent jobs:");
    for (const job of report.recent) {
      pushJobDetails(lines, job, {
        showDuration: true,
        showLog: job.status === "failed"
      });
    }
    lines.push("");
  } else if (report.running.length === 0 && !report.latestFinished) {
    lines.push("No jobs recorded yet.", "");
  }

  if (report.needsReview) {
    lines.push("The stop-time review gate is enabled.");
    lines.push("Ending the session will trigger a fresh Codex adversarial review and block if it finds issues.");
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

export function renderJobStatusReport(job) {
  const lines = ["# Codex Job Status", ""];
  pushJobDetails(lines, job, {
    showElapsed: job.status === "queued" || job.status === "running",
    showDuration: job.status !== "queued" && job.status !== "running",
    showLog: true,
    showCancelHint: true,
    showResultHint: true,
    showReviewHint: true,
    showRecord: true
  });
  if (job.live?.unavailable) lines.push(`Live controls unavailable: ${job.live.unavailable}`);
  else if (job.live) {
    lines.push("", `Interrupting: ${job.live.interrupting ? "yes" : "no"}`);
    for (const message of job.live.pendingMessages ?? []) {
      const status = message.note ? `${message.status}; ${message.note}` : message.status;
      lines.push(`Pending message ${message.id} (${status}): ${message.input.map((item) => item.text).join("\n")}`);
    }
    for (const question of job.live.questions ?? []) {
      const expires = question.expiresAt == null ? "" : ` (expires ${new Date(question.expiresAt).toISOString()})`;
      lines.push(`Waiting for answer: ${question.requestId}${expires}`,
        JSON.stringify(question.questions, null, 2),
        `Answer: /codex:answer ${job.id} --request-id ${question.requestId} --answers-file <path>`);
    }
    for (const notification of job.live.notifications ?? []) {
      lines.push(`Notification ${notification.id} (received ${notification.receivedAt}): ${notification.message}`);
    }
    for (const change of job.live.partialChanges ?? []) lines.push(`File change (${change.status}): ${change.path}`);
    for (const message of job.live.undeliveredMessages ?? []) lines.push(`Not observed in thread history before turn ended: ${message.id}`);
    if (job.live.workspaceStatus) lines.push("Workspace status at interruption (includes pre-existing changes):", job.live.workspaceStatus);
    if (job.live.error) lines.push(job.live.error);
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

export function renderStoredJobResult(job, storedJob) {
  const threadId = storedJob?.threadId ?? job.threadId ?? null;
  const footerJob = storedJob ?? job;
  const sessionFooter = formatSessionFooter(footerJob, threadId).join("\n");
  const sandboxDetails = formatSandboxDetails(storedJob) || formatSandboxDetails(job);
  const sandboxSuffix = sandboxDetails ? `\n${sandboxDetails}\n` : "";
  if (isStructuredReviewStoredResult(storedJob) && storedJob?.rendered) {
    const output = storedJob.rendered.endsWith("\n") ? storedJob.rendered : `${storedJob.rendered}\n`;
    if (!threadId) {
      return `${output}${sandboxSuffix}`;
    }
    return `${output}\n${sessionFooter}\n${sandboxSuffix}`;
  }

  const rawOutput =
    (typeof storedJob?.result?.rawOutput === "string" && storedJob.result.rawOutput) ||
    (typeof storedJob?.result?.codex?.stdout === "string" && storedJob.result.codex.stdout) ||
    "";
  if (rawOutput) {
    const output = rawOutput.endsWith("\n") ? rawOutput : `${rawOutput}\n`;
    if (!threadId) {
      return `${output}${sandboxSuffix}`;
    }
    return `${output}\n${sessionFooter}\n${sandboxSuffix}`;
  }

  if (storedJob?.rendered) {
    const output = storedJob.rendered.endsWith("\n") ? storedJob.rendered : `${storedJob.rendered}\n`;
    if (!threadId) {
      return `${output}${sandboxSuffix}`;
    }
    return `${output}\n${sessionFooter}\n${sandboxSuffix}`;
  }

  const lines = [
    `# ${job.title ?? "Codex Result"}`,
    "",
    `Job: ${formatJobId(job)}`,
    `Status: ${job.status}`
  ];
  if (sandboxDetails) lines.push(sandboxDetails);

  lines.push(...formatSessionFooter(footerJob, threadId));

  if (job.summary) {
    lines.push(`Summary: ${job.summary}`);
  }

  if (job.errorMessage) {
    lines.push("", job.errorMessage);
  } else if (storedJob?.errorMessage) {
    lines.push("", storedJob.errorMessage);
  } else {
    lines.push("", "No captured result payload was stored for this job.");
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

export function renderRunningJobResult(job, latestAssistantMessage) {
  const threadId = job.threadId ?? null;
  const sessionFooter = formatSessionFooter(job, threadId).join("\n");
  const statusSummary = renderBriefJobStatus(job).trimEnd();
  if (latestAssistantMessage?.text) {
    const parts = [
      "[本轮进行中 · 以下为最近一份已完成的回复，非最终结果]",
      "",
      latestAssistantMessage.text.trimEnd()
    ];
    if (sessionFooter) parts.push("", sessionFooter);
    parts.push("", statusSummary);
    return `${parts.join("\n")}\n`;
  }
  const parts = ["[本轮进行中 · 尚无已完成的回复]"];
  if (sessionFooter) parts.push("", sessionFooter);
  parts.push("", statusSummary);
  return `${parts.join("\n")}\n`;
}

export function renderCancelReport(job) {
  const lines = [
    "# Codex Cancel",
    "",
    `Cancelled ${job.id}.`,
    ""
  ];

  if (job.title) {
    lines.push(`- Title: ${job.title}`);
  }
  if (job.summary) {
    lines.push(`- Summary: ${job.summary}`);
  }
  lines.push("- Check `/codex:status` for the updated queue.");

  return `${lines.join("\n").trimEnd()}\n`;
}

// What a director reads between events: one line per job it may still act on,
// and for one job only what it can act on now. The full report (config, every
// thread the repository ever ran, progress previews) is for a person or a
// debugging pass; read by an agent with several jobs out, it filled the
// context with tens of thousands of characters nobody needed.
const BRIEF_FINISHED = 5;

function briefClip(text, limit) {
  const flat = String(text ?? "").replace(/\s*[\r\n]+\s*/g, " ").trim();
  return flat.length > limit ? `${flat.slice(0, limit - 1)}…` : flat;
}

function swarmSummaryLines(swarm, indent = "") {
  if (!swarm) return [];
  const lines = [];
  const head = [swarm.title ? briefClip(swarm.title, 80) : null,
    swarm.members?.length ? `${swarm.members.length} member(s)` : null].filter(Boolean).join(" · ");
  const roster = (swarm.members ?? []).map((member) => `${member.name}: ${member.state}`).join(", ");
  if (head || roster) {
    lines.push(`${indent}Swarm: ${head}${roster ? `${head ? " " : ""}(${briefClip(roster, 200)})` : ""}`);
  }
  if (swarm.recentPosts?.length) {
    lines.push(`${indent}Board${swarm.boardHead != null ? ` (#${swarm.boardHead})` : ""}:`);
    for (const post of swarm.recentPosts) {
      const seq = post.seq != null ? `#${post.seq} ` : "";
      lines.push(`${indent}  ${seq}${post.agent || "unknown"}: ${briefClip(post.text, 140)}`);
    }
  }
  return lines;
}

function briefJobLine(job) {
  const active = job.status === "queued" || job.status === "running";
  const parts = [`${formatJobId(job)} ${job.status || "unknown"}`];
  if (job.kindLabel) parts.push(job.kindLabel);
  if (active && job.phase && job.phase !== job.status) parts.push(job.phase);
  const time = active ? job.elapsed : job.duration;
  if (time) parts.push(time);
  if (active && job.progressAgeMinutes != null) parts.push(`last progress ${job.progressAgeMinutes}m ago`);
  if (active && job.swarm) {
    const count = job.swarm.members?.length ?? 0;
    const head = job.swarm.boardHead != null ? ` #${job.swarm.boardHead}` : "";
    parts.push(`swarm ${count}w${head}`);
  }
  if (job.ownerAlive === false && active) parts.push("owner exited");
  const live = job.live && !job.live.unavailable ? job.live : null;
  for (const question of live?.questions ?? []) parts.push(`waiting for answer request=${question.requestId}`);
  if (live?.notifications?.length) parts.push(`${live.notifications.length} undelivered note(s)`);
  if (live?.pendingMessages?.length) {
    const note = live.pendingMessages.find((message) => message.note)?.note;
    parts.push(`${live.pendingMessages.length} pending message(s)${note ? ` (${note})` : ""}`);
  }
  if (live?.interrupting) parts.push("interrupting");
  if (job.otherSession) parts.push("other session");
  if (job.errorMessage && !active) parts.push(`error: ${briefClip(job.errorMessage, 160)}`);
  return parts.join(" · ");
}

export function renderBriefStatusReport(report) {
  const jobs = report.threads ?? [...report.running, report.latestFinished, ...report.recent].filter(Boolean);
  const active = jobs.filter((job) => job.status === "queued" || job.status === "running");
  const finished = jobs.filter((job) => job.status !== "queued" && job.status !== "running" && !job.otherSession);
  const shown = finished.slice(0, BRIEF_FINISHED);
  const lines = [];
  if (active.length) lines.push("Active:", ...active.map((job) => `- ${briefJobLine(job)}`));
  else lines.push("No active jobs.");
  if (shown.length) lines.push("Recently finished:", ...shown.map((job) => `- ${briefJobLine(job)}`));
  if (finished.length > shown.length) lines.push(`(${finished.length - shown.length} older finished job(s) not shown)`);
  return `${lines.join("\n")}\n`;
}

export function renderBriefJobStatus(job) {
  const lines = [briefJobLine(job)];
  const active = job.status === "queued" || job.status === "running";
  if (job.errorMessage && active) lines.push(`Error: ${briefClip(job.errorMessage, 300)}`);
  if (job.live?.unavailable) lines.push(`Live: ${briefClip(job.live.unavailable, 200)}`);
  else if (job.live) {
    for (const question of job.live.questions ?? []) lines.push(questionStatusLine(question));
    for (const note of job.live.notifications ?? []) lines.push(`Note: ${briefClip(note.message, 400)}`);
    for (const message of job.live.pendingMessages ?? []) {
      const status = message.note ? `${message.status}; ${message.note}` : message.status;
      lines.push(`Pending message ${message.id} (${status}): ${briefClip((message.input ?? []).map((item) => item.text).join(" "), 160)}`);
    }
    if (job.live.error) lines.push(briefClip(job.live.error, 300));
  }
  if (active && job.swarm) {
    lines.push(...swarmSummaryLines(job.swarm));
  }
  if (active && job.progressPreview?.length) {
    lines.push("Recent:", ...job.progressPreview.slice(-3).map((line) => `  ${briefClip(line, 160)}`));
  }
  if (!active) lines.push(`Output: result ${job.id}`);
  return `${lines.join("\n")}\n`;
}
