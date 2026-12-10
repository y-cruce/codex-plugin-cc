import { clean, duration, shortPath, tailLimit, tokens } from './format.ts'

export type LiveView = {
  // Kept as a defensive ownership marker; session-filtered polls leave it false.
  foreign?: boolean
  schemaVersion: 1
  recordId?: string
  jobId: string
  label: string
  activitySummary?: string
  status: 'queued' | 'running' | 'waiting-for-answer' | 'completed' | 'failed' | 'cancelled'
  startedAt: string
  endedAt: string | null
  threadId: string | null
  turnId: string | null
  executor?: { kind: 'codex' | 'acp'; label: string }
  // Absent on views written before the pane showed them, and null while the
  // record does not know one.
  model?: string | null
  effort?: string | null
  activeCommands: { itemId: string; command: string; cwd: string; startedAt: string; agentThreadId?: string }[]
  lastMessage: { kind: 'assistant' | 'reasoning'; text: string; at: string } | null
  // When the agent began the thinking it is still doing; absent on views
  // written before the pane showed it.
  thinkingSince?: string | null
  compactingSince?: string | null
  files: { path: string; kind: 'add' | 'update' | 'delete'; additions: number | null; deletions: number | null }[]
  usage: { inputTokens: number; outputTokens: number; cachedInputTokens: number; complete: boolean; contextUsed?: number | null; contextSize?: number | null }
  pendingQuestion: { requestId: string; text: string; openedAt: string; expiresAt: string | null } | null
  plan?: { entries: { content: string; status: string; priority?: string }[]; markdown: string | null; uri?: string | null } | null
  prompt?: string | null
  queuedPrompts?: { seq?: string; id?: string; jobId?: string; turnId?: string; mode?: 'queued' | 'steer'; text: string }[]
  activeRoundId?: string | null
  latestRoundId?: string | null
  rounds?: {
    jobId: string
    sessionId: string | null
    // The name its own dispatch was given. Absent on rounds recorded before the
    // pane needed one, and on a round whose dispatch named nothing.
    label?: string | null
    prompt: string | null
    queued?: boolean
    executorTurnIds: string[]
    firstSeq: string
    lastSeq: string
    usage: { inputTokens: number; outputTokens: number; cachedInputTokens: number; complete: boolean }
    result: unknown
    status: 'running' | 'waiting-for-answer' | 'completed' | 'failed' | 'cancelled'
    startedAt: string | null
    endedAt: string | null
  }[]
  history: { committedSeq: string; continuity: 'complete' | 'partial' | 'legacy' }
  subAgents?: { threadId: string; path: string; status: string; endedAt: string | null; lastActivity?: string; task?: string; startedSeq?: string }[]
  tail: {
    seq: string; positionSeq?: string; at: string; type: string; text: string; answer?: string; body?: string; from?: string
    output?: string; exitCode?: number | null; durationMs?: number | null; agent?: string; agentThreadId?: string
    files?: { path: string; kind: string; additions: number | null; deletions: number | null }[]; status?: string; failed?: boolean
    items?: LiveView['tail']; foldKey?: string
  }[]
}

export type TailRow = LiveView['tail'][number]

export const PANE_USER_PREFIX = '[From user via tasks pane]'

export const PROSE = /^(message|reasoning|question|director|control|source|plan|tool\.progress|job\.(failed|cancelled))/

export const FILE_VERBS: Record<string, string> = { add: 'Write', update: 'Update', delete: 'Delete', move: 'Move' }

// A trace read hours later needs the time a round finished, not only how long
// it took; the date is what the row above it already places.
const clock = (iso: string) => new Date(iso).toTimeString().slice(0, 5)

// A thread is over when it has no active round. Legacy views have no round
// fields, so their terminal state keeps the prior endedAt/status definition.
export function isOver(view: Pick<LiveView, 'status' | 'endedAt' | 'activeRoundId'>): boolean {
  if (view.status === 'queued') return false
  if (Object.hasOwn(view, 'activeRoundId')) return view.activeRoundId === null
  return Boolean(view.endedAt) || ['completed', 'failed', 'cancelled'].includes(view.status)
}

export function hasActiveRound(view: Pick<LiveView, 'status' | 'endedAt' | 'activeRoundId'>): boolean {
  if (view.activeRoundId !== undefined) return Boolean(view.activeRoundId)
  return !isOver(view) && view.status !== 'queued'
}

export function isCompacting(view: Pick<LiveView, 'status' | 'endedAt' | 'activeRoundId' | 'compactingSince'>): boolean {
  return !isOver(view) && Boolean(view.compactingSince)
}

// A thread spans every round it has had, and the reader is watching the newest
// one: its clock and its tokens are the figures worth drawing. A lone job has
// no rounds.
export function latestRound(data: Pick<LiveView, 'rounds' | 'latestRoundId'>) {
  return data.rounds?.find(round => round.jobId === data.latestRoundId)
}

// Nonzero exits keep a visible command row.
export function isQuietCommand(event: TailRow): boolean {
  return event.type === 'command.started'
    || event.type === 'command.output.delta'
    || event.type === 'command.interaction'
    || (event.type === 'command.completed' && event.status !== 'failed' && (event.exitCode == null || event.exitCode === 0))
}

export function isFileRow(event: TailRow): boolean {
  return String(event.type ?? '').startsWith('fileChange') && Boolean(event.files?.length)
}

export function isToolRow(event: TailRow): boolean {
  return event.type === 'tool.started' || event.type === 'tool.updated' || event.type === 'tool.completed'
}

export function failedTool(event: TailRow): boolean {
  return event.status === 'failed' || /^\S+ failed:/.test(event.text)
}

// A heredoc command carries its own newlines, so the command is one row
// whatever it contains and the output comes from its own field. What
// follows the first line is a patch body or a script: spelling its breaks
// out fills the row with glyphs, so the row says it was cut and stops.
export function commandText(text: string): string {
  const [first, ...rest] = clean(text).replace(/^\$\s*/, '').split(/\n| ⏎ /)
  return rest.some(part => part.trim()) ? `${first!.trimEnd()} …` : first!
}

export function interactionText(text: string): string {
  const body = clean(text).replace(/^stdin(?:\s+\S+)?:\s*/, '')
  const lines = body.split(/\n|\s*⏎\s*/).map(line => line.trim()).filter(Boolean)
  if (!lines.length) return body.trim()
  const first = lines[0]!.replace(/(?:\\r\\n|\\n|\\t)+/g, ' ').replace(/\s+/g, ' ').trim()
  return lines.length > 1 ? `${first} …` : first
}

export function isSleepCommand(event: TailRow): boolean {
  return isQuietCommand(event)
    && /^(?:cd \S+ && )?sleep \d+(?:\.\d+)?(?: && date '[^']*')?$/.test(commandText(event.text).trim())
}

export function checkTask(event: TailRow): string | null {
  return isToolRow(event) && !failedTool(event)
    ? /^manage_task\s+(?:started|updated|completed):\s*Check background (\S+)$/.exec(event.text)?.[1] ?? null
    : null
}

export function workKind(event: TailRow): 'command' | 'edit' | 'read' | 'search' | 'list' | 'tool' {
  if (isQuietCommand(event)) return 'command'
  if (isFileRow(event)) return 'edit'
  const name = event.text.split(/\s/, 1)[0]!.toLowerCase()
  return name.startsWith('read') ? 'read' : /^(grep|glob|search|find)/.test(name) ? 'search' : /^(list|ls)$/.test(name) ? 'list' : 'tool'
}

// `Tool started: Read /very/long/path` is the event's own wording; a row should
// read as the work itself, with the path cut to what fits.
export function toolTitle(text: string, columns?: number): string {
  const title = text.replace(/^\S+\s+(started|completed|failed|cancelled|updated|in_progress|pending):\s*/, '')
  if (columns === undefined) return title
  return title.replace(/(^|\s)(\/\S+)/g, (_, space, path) => `${space}${shortPath(path, Math.max(12, Math.floor(columns / 2)))}`)
}

export function paneSender(text: string): { sender: 'Director' | 'User'; body: string } {
  const body = clean(text)
  return body.startsWith(`${PANE_USER_PREFIX}\n`)
    ? { sender: 'User', body: body.slice(PANE_USER_PREFIX.length + 1) }
    : { sender: 'Director', body }
}

// Group before applying the display limit; persisted positions survive tail
// replacement and summaries remain visible after their source rows expire.
export function agentSummaries(data: LiveView) {
  return (data.subAgents ?? []).map(agent => {
    const belongs = (event: TailRow) => event.agentThreadId
      ? event.agentThreadId === agent.threadId
      : event.agent === agent.path || event.text.startsWith(`⇢ sub-agent ${agent.path} `)
    const events = data.tail.filter(belongs)
    const latest = events.filter(event => event.agent && (!agent.endedAt || event.at <= agent.endedAt))
      .reduce<TailRow | undefined>((last, event) => !last || BigInt(event.seq) > BigInt(last.seq) ? event : last, undefined)
    const activity = (agent.lastActivity ?? latest?.text.replace(`[${agent.path}] `, '') ?? '').replace(/^(assistant|reasoning):\s*/, '')
    const status = agent.status === 'completed' ? 'done' : ['failed', 'interrupted'].includes(agent.status) ? 'failed' : 'running'
    const index = agent.startedSeq ? data.tail.findLastIndex(event => BigInt(event.positionSeq ?? event.seq) < BigInt(agent.startedSeq!)) + 1 : data.tail.findIndex(belongs)
    // The first line is the agent: who it is, how it is doing, what it was
    // sent to do. What it is doing now goes under it, indented, where a long
    // command cannot crowd the name off the row.
    return { index, path: agent.path, status, task: agent.task ?? null, text: `⇢ ${agent.path} · ${status}${agent.task ? ` · ${agent.task}` : ''}`, detail: activity || null }
  })
}

export function buildTraceEntries(data: LiveView, columns: number | undefined, maxTail: number | undefined, rows: number | undefined, fullTrace: boolean) {
  const rounds = fullTrace ? (data.rounds ?? []).filter(round => round.prompt) : []
  const opening = rounds.length ? rounds[0]!.prompt : data.prompt
  const warnings = new Set<string>()
  const agents = agentSummaries(data)
  const tail = data.tail.filter(event => {
    if (event.agent || event.agentThreadId || event.type === 'agent.activity') return false
    if (event.text.startsWith('⇢ sub-agent ')) return false
    if (event.type === 'job.started') return false
    // The heading already says the thread completed, and across rounds the row
    // only breaks the trace where one question ends and the next begins. A
    // failure or a cancellation still carries its reason, so those stay.
    if (event.type === 'job.completed') return false
    if (event.type === 'question.closed') return false
    // An agent's thinking is not what the reader is watching for, and one that
    // streams raw thought rather than a summary buries the trace under it: the
    // last job put seventy-five thousand characters of it in one row.
    if (String(event.type ?? '').startsWith('reasoning')) return false
    if ((event.type === 'tool.started' || event.type === 'tool.completed') && event.text.startsWith('dynamicToolCall')) return false
    if (event.type === 'tool.started') {
      const title = toolTitle(event.text, columns)
      if (data.tail.some(later => later.type === 'tool.completed' && toolTitle(later.text, columns) === title)) return false
    }
    if (event.type === 'source.warning') {
      if (warnings.has(event.text)) return false
      warnings.add(event.text)
    }
    return true
  }).slice(-(maxTail ?? tailLimit(rows)))

  const grouped: TailRow[] = []
  const summary = (agent: { text: string; detail: string | null }) =>
    ({ seq: '', at: '', type: 'agent.summary', text: agent.text, ...(agent.detail ? { output: agent.detail } : {}) })

  // What the director asked for a round belongs where that round begins, and
  // how the round ended where it stops: without them the rounds run together
  // as one unbroken answer. The first brief already opens the trace above, and
  // a round still going has no foot to draw. The ending sorts one past the
  // round's last event so it lands before the next round's brief.
  const marks: TailRow[] = []
  rounds.forEach((round, index) => {
    if (index) marks.push({ seq: round.firstSeq, at: round.startedAt ?? '', type: 'control.message.updated', text: `director → ${round.queued ? 'queue' : 'message'}: ${round.prompt!}` })
    if (!round.endedAt) return
    const counted = round.usage.inputTokens > 0 || round.usage.outputTokens > 0 || round.usage.cachedInputTokens > 0
    const spent = Date.parse(round.endedAt) - Date.parse(round.startedAt ?? round.endedAt)
    const counts = counted ? ` · ↓${tokens(round.usage.outputTokens)} tokens` : ''
    marks.push({
      seq: `${BigInt(round.lastSeq) + 1n}`,
      at: round.endedAt,
      type: 'round.ended',
      status: round.status,
      text: `✻ ${round.status} · ${duration(spent)}${counts} · ${clock(round.endedAt)}`,
    })
  })

  const stream: TailRow[] = []
  for (const agent of agents.filter(agent => agent.index < 0)) stream.push(summary(agent))
  data.tail.forEach((event, index) => {
    while (marks.length && event.seq && BigInt(event.seq) >= BigInt(marks[0]!.seq)) stream.push(marks.shift()!)
    for (const agent of agents.filter(agent => agent.index === index)) stream.push(summary(agent))
    if (tail.includes(event)) stream.push(event)
  })
  for (const agent of agents.filter(agent => agent.index === data.tail.length)) stream.push(summary(agent))
  stream.push(...marks)

  for (let i = 0; i < stream.length; i++) {
    let j = i
    let task: string | null = null
    let lastCheck = -1
    while (j < stream.length) {
      if (isSleepCommand(stream[j]!)) { j++; continue }
      const checked = checkTask(stream[j]!)
      if (!checked) break
      if (task && checked !== task) { j = lastCheck + 1; break }
      task = checked
      lastCheck = j++
    }
    const slice = stream.slice(i, j)
    if (task && slice.some(isSleepCommand)) {
      grouped.push({ ...slice.at(-1)!, type: 'wait.group', text: task, items: slice })
      i = j - 1
      continue
    }
    const event = stream[i]!
    const work = isQuietCommand(event) || isFileRow(event) || (isToolRow(event) && !failedTool(event))
    const last = grouped.at(-1)
    if (work) {
      if (last?.type === 'work.group') {
        grouped[grouped.length - 1] = {
          ...event,
          type: 'work.group',
          text: '',
          foldKey: last.foldKey,
          items: [...last.items!, event],
        }
      } else {
        grouped.push({ ...event, type: 'work.group', text: '', foldKey: event.positionSeq ?? event.seq, items: [event] })
      }
    } else {
      grouped.push(event)
    }
  }

  const kind = data.lastMessage?.kind
  const isKind = (event: TailRow) => !event.agent && String(event.type ?? '').startsWith(kind === 'assistant' ? 'message' : 'reasoning')
  const newest = kind ? grouped.findLastIndex(isKind) : -1
  // In a full trace, lastMessage replaces the newest 300-character preview from
  // where its own stretch begins. An inline row keeps that short event preview.
  const from = newest >= 0 ? Number(grouped[newest]!.from ?? 0) : 0
  return { rounds, opening, grouped, newest, from }
}

export function summarizeWorkGroup(items: TailRow[], active: boolean) {
  const commands = items.filter(isQuietCommand)
  const edits = items.filter(isFileRow)
  const latestEdits = new Map<string, { file: NonNullable<TailRow['files']>[number]; failed: boolean }>()
  for (const item of edits) for (const file of item.files!) latestEdits.set(file.path, { file, failed: item.status === 'failed' })
  const files = [...latestEdits.values()].map(entry => entry.file)
  const failed = [...latestEdits.values()].some(entry => entry.failed)
  const known = files.filter(file => file.additions != null)
  const added = known.reduce((sum, file) => sum + file.additions!, 0)
  const removed = known.reduce((sum, file) => sum + (file.deletions ?? 0), 0)
  const counts = `${added ? ` +${added}` : ''}${removed ? ` -${removed}` : ''}`
  const clauses = (['edit', 'search', 'read', 'list', 'tool', 'command'] as const).flatMap(kind => {
    const count = kind === 'command' ? commands.length : kind === 'edit' ? files.length : items.filter(item => workKind(item) === kind).length
    if (!count) return []
    const verbs = {
      edit: ['editing', 'edited'],
      search: ['searching for', 'searched for'],
      read: ['reading', 'read'],
      list: ['listing', 'listed'],
      tool: ['calling', 'called'],
      command: ['running', 'ran'],
    }
    const noun = kind === 'command' ? 'shell command' : kind === 'edit' || kind === 'read' ? 'file' : kind === 'search' ? 'pattern' : kind === 'list' ? 'directory' : 'tool'
    const plural = kind === 'list' ? 'directories' : `${noun}s`
    return [`${verbs[kind][active ? 0 : 1]} ${count} ${count === 1 ? noun : plural}${kind === 'edit' ? counts : ''}`]
  })
  const label = clauses.map((clause, i) => i ? clause : clause[0]!.toUpperCase() + clause.slice(1)).join(', ')
  return { label, added, removed, failed, counts }
}
