// The executor label a task list shows. An ACP dispatch is not always Qoder:
// the command it was launched from names dsh, qoder, or some other agent, and a
// record written before the launch was observed has nothing else to go on.
export function executorView(job) {
  const executor = job?.executor ?? "codex";
  const command = String(job?.request?.executorCommand ?? "").replace(/\\/g, "/").split("/").at(-1);
  const acpLabel = /^dsh(?:-[\w-]+)?(?:\.(?:exe|cmd))?$/i.test(command) ? "DSH"
    : /^qoder(?:cli)?(?:\.(?:exe|cmd))?$/i.test(command) ? "Qoder"
    : /^agy(?:_acp_server)?(?:\.(?:par|exe))?$/i.test(command) ? "Antigravity"
    : /^(?:cc-acp|claude-agent-acp)(?:\.(?:mjs|js|exe|cmd))?$/i.test(command) ? "CCA"
    : /^freehand(?:-acp)?(?:\.(?:sh|mjs|js|exe|cmd))?$/i.test(command) ? "Freehand"
    : /^pi-acp(?:\.(?:sh|mjs|js|exe|cmd))?$/i.test(command) ? "Pi" : "ACP";
  return { kind: executor, label: executor === "acp" ? acpLabel : "Codex" };
}
