import type { Elements, TextProps } from 'claude-code'
import { clean, clip, contextWindow, duration, elapsed, shortPath, tokens, waiting } from './format.ts'
import type { Terminal } from './format.ts'
import { markdown } from './markdown.ts'
import {
  agentSummaries,
  buildTraceEntries,
  checkTask,
  commandText,
  failedTool,
  FILE_VERBS,
  interactionText,
  isCompacting,
  isFileRow,
  isOver,
  isQuietCommand,
  latestRound,
  PANE_USER_PREFIX,
  paneSender,
  PROSE,
  summarizeWorkGroup,
  toolTitle,
} from './trace-model.ts'
import type { LiveView, TailRow } from './trace-model.ts'
export { clip } from './format.ts'
export { agentSummaries, isCompacting, isOver, latestRound, PANE_USER_PREFIX } from './trace-model.ts'
export type { LiveView } from './trace-model.ts'

// What a caller that takes presses lends the trace so a fold can open.
export type Fold = { Button: Elements['terminal']['Button']; isOpen: (key: string) => boolean; toggle: (key: string) => void }

const colors = { queued: 'gray', running: 'cyan', 'waiting-for-answer': 'magenta', completed: 'green', failed: 'red', cancelled: 'gray' }
// Well clear of the pane's own ground (rgb(42,42,42) by default), so the brief
// reads as a slab laid on it rather than as another run of text.
const BRIEF = 'rgb(80,80,80)'

export function statusText(jobs: LiveView[], now: number): string | undefined {
  const running = jobs.filter(data => data.status === 'running' || data.status === 'waiting-for-answer')
  if (!running.length) return undefined
  const executor = running[0]?.executor?.label ?? 'Codex'
  return `${executor} · ${running.length} running · ${running.map(data => {
    const command = data.activeCommands.find(command => !command.agentThreadId)
    const detail = isCompacting(data) ? `Compacting context ${elapsed(data.compactingSince!, now)}` : command ? `$ ${clip(command.command, 30)}`
      : data.files.length ? `✎ ${data.files.length} files` : clip(data.tail.at(-1)?.text ?? '', 30)
    return `${clip(data.label, 80)} ${elapsed(latestRound(data)?.startedAt ?? data.startedAt, now)}${detail ? ` ${detail}` : ''}`
  }).join(' · ')}`
}

function communicationTree(ui: Pick<Elements['terminal'], 'Box' | 'Text'>, kind: 'reply' | 'message' | 'steer' | 'queue' | 'interrupt' | 'notification', text: string, columns: number) {
  const { Box, Text } = ui
  const notified = kind === 'notification'
  const color = 'cyan'
  const { sender, body } = kind === 'message' || kind === 'steer' || kind === 'queue' || kind === 'interrupt'
    ? paneSender(text)
    : { sender: 'Director', body: clean(text) }
  return Box({ flexDirection: 'column', paddingLeft: 0, width: columns, children: [
    Text({ color, bold: true, wrap: 'wrap', children: notified ? '◇ ↑ Executor notification' : `◆ ↓ ${sender} ${kind}` }),
    Box({ paddingLeft: 2, children: Text({ color, wrap: 'wrap', children: body }) }),
  ] })
}

export function terminalTree(ui: Pick<Elements['terminal'], 'Box' | 'Text'>, terminal: Terminal, label: string, columns: number, agents: string[] = []) {
  const { Box, Text } = ui
  const status = { DONE: 'completed', FAILED: 'failed', QUESTION: 'question', NOTIFIED: 'notified', TIMEOUT: 'paused' }[terminal.kind]
  const color = terminal.kind === 'QUESTION' ? 'magenta' : terminal.kind === 'NOTIFIED' ? 'cyan' : undefined
  const dimColor = terminal.kind === 'TIMEOUT'
  return Box({ flexDirection: 'column', children: [
    Text({ color, dimColor, wrap: 'truncate-end', children: clip(`● Codex · ${label} · ${status}`, columns) }),
    ...agents.map(text => Box({ paddingLeft: 2, children: Text({ dimColor: true, wrap: 'truncate-end', children: clip(text, Math.max(1, columns - 2)) }) })),
    ...(terminal.kind === 'NOTIFIED' ? [communicationTree(ui, 'notification', terminal.text, columns)]
      : terminal.kind !== 'TIMEOUT' && terminal.text ? [Box({ paddingLeft: 2, width: columns, children: Text({
      dimColor, wrap: 'wrap', children: clean(terminal.text),
    }) })] : []),
  ] })
}

// `maxTail` lets a caller that scrolls (the tasks pane) draw the whole trace,
// including the brief and complete newest message, and let its surface window
// it; a tool row inline in the transcript keeps the short event previews.
// `headingLast` puts the status line under the trace: a row in the transcript
// is read top down and announces itself first, while a pane already names the
// task in its tabs and wants its foot to say how the task is doing.
// The plan is where the work is going, so it sits at the foot of the pane
// rather than scrolling away in the trace: one line per step, marked with
// where it stands. A plan whose steps are all done has nothing left to say,
// and neither has one on a job that is over, so both draw nothing.
function planLines(ui: Pick<Elements['terminal'], 'Box' | 'Text'>, data: LiveView, columns: number) {
  const { Box, Text } = ui
  const entries = data.plan?.entries ?? []
  const done = entries.filter(step => step.status === 'completed').length
  if (isOver(data)) return []
  if (!entries.length) {
    const text = data.plan?.markdown || data.plan?.uri
    return text ? [Text({ children: ' ' }), Text({ dimColor: true, wrap: 'wrap', children: `Plan\n${clean(text)}` })] : []
  }
  if (done === entries.length) return []
  const mark: Record<string, string> = { completed: '☑', in_progress: '▸' }
  return [Text({ children: ' ' }), Box({ flexDirection: 'column', width: columns, children: [
    Text({ dimColor: true, wrap: 'truncate-end', children: clip(`Plan · ${done}/${entries.length}${data.plan?.markdown ? `: ${data.plan.markdown}` : ''}`, columns) }),
    ...entries.map(step => Text({ dimColor: step.status !== 'in_progress', wrap: 'truncate-end',
      children: clip(`  ${mark[step.status] ?? '☐'} ${step.content}`, columns) })),
  ] })]
}

export function liveTree(ui: Pick<Elements['terminal'], 'Box' | 'Text' | 'Markdown'>, data: LiveView, columns: number, now: number, rows?: number, result?: { kind: 'DONE' | 'FAILED' }, maxTail?: number, headingLast = false, fold?: Fold) {
  const { Box, Text } = ui
  const fullTrace = maxTail !== undefined
  const executor = data.executor?.label ?? 'Codex'
  const status = result ? result.kind === 'DONE' ? 'completed' : 'failed' : data.status
  const compacting = !result && isCompacting(data) ? data.compactingSince : null
  const thinking = !compacting && !result && !isOver(data) && data.thinkingSince ? data.thinkingSince : null
  const stalled = data.status === 'running' && data.tail.length && !thinking && !compacting ? now - Date.parse(data.tail.at(-1)!.at) : 0
  // A thread's own clock and counts run across every round it has had, which
  // says nothing about the question in hand: the header measures the newest round.
  const current = latestRound(data)
  const usage = current?.usage ?? data.usage
  const startedAt = current?.startedAt ?? data.startedAt
  // Agents without token counts leave this segment out.
  const counted = usage.inputTokens > 0 || usage.outputTokens > 0 || usage.cachedInputTokens > 0
  const { contextUsed, contextSize } = data.usage
  const context = contextUsed == null ? '' : ` · ${headingLast ? '' : 'ctx '}${tokens(contextUsed)}${contextSize != null && contextSize > 0
    ? `/${contextWindow(contextSize)} (${Math.round(contextUsed / contextSize * 100)}%)` : ''}`
  const footerOnlyTime = headingLast && status === 'running' && !data.activitySummary
  const header = [
    { text: headingLast ? '● ' : `● ${executor} · ` },
    ...(headingLast ? [] : [{ text: data.label, bold: true }]),
    ...(headingLast && status === 'running'
      ? data.activitySummary ? [{ text: data.activitySummary, color: colors[status] }] : []
      : [{ text: `${headingLast ? '' : ' · '}${status}`, color: colors[status] }]),
    { text: `${footerOnlyTime ? '' : ' · '}${data.endedAt ? duration(Date.parse(data.endedAt) - Date.parse(startedAt)) : elapsed(startedAt, now)}${result ? ` · ${data.files.length} files` : counted ? ` · ↓${tokens(usage.outputTokens)}${headingLast ? '' : ' tokens'}` : ''}` },
    { text: context },
    { text: !result && stalled > 120000 ? ` · no progress ${Math.floor(stalled / 60000)}m` : '', dimColor: true },
  ]
  // Clip once across styled segments, preserving the terminal cell budget.
  let remaining = Array.from(clip(header.map(part => part.text).join(''), columns)).length
  const lines = [Text({ color: status === 'waiting-for-answer' ? 'magenta' : undefined, children: header.map(({ text, ...style }) => {
    const chars = Array.from(clip(text, columns))
    const shown = chars.slice(0, remaining).join('')
    remaining = Math.max(0, remaining - chars.length)
    return Text({ ...style, children: shown })
  }) })]
  const heading = lines.pop()!
  columns = Math.max(1, columns - 2)
  const tree = () => {
    const body = Box({ flexDirection: 'column', paddingLeft: 2, children: Box({ flexDirection: 'column', width: columns, children: lines }) })
    // A heading under the trace is a footer: it needs the gap above it that a
    // heading above one gets for free from the row that precedes it. The gap is
    // a blank row rather than a margin, because a margin belongs to no element
    // and the pane's own ground -- a mid grey -- is what shows through it.
    const plan = planLines(ui, data, columns)
    return Box({ flexDirection: 'column', children: headingLast
      ? [Box({ flexGrow: 1, children: [body] }), ...plan, Text({ children: ' ' }), heading]
      : [heading, body, ...plan] })
  }
  let previousBlock = false
  let hasContent = false
  // Set as each entry of the trace begins: entries stand a blank row apart the
  // way Claude Code's own tool rows do, while the rows an entry carries -- a
  // fold's items, a failed command's output -- stay against it.
  let entry = false
  const separate = (block: boolean) => {
    if (hasContent && (entry || block || previousBlock)) lines.push(Text({ children: ' ' }))
    entry = false
    previousBlock = block
    hasContent = true
  }
  const add = (text: string, props: TextProps = {}) => {
    separate(false)
    lines.push(Text({ ...props, wrap: 'truncate-end', children: clip(text, columns) }))
  }
  const prose = (text: string, props: TextProps = {}, block = true) => {
    separate(block)
    lines.push(Text({ ...props, wrap: 'wrap', children: clean(text) }))
  }
  // In a thread the brief sits between rounds, where the agent's own messages
  // carry the same '›' and dim text made it the quietest thing on screen. A
  // slab a shade off the pane's ground separates what was asked from what came
  // back, and the text on it reads at full strength. A transcript row has no
  // ground of its own to sit on, so there it keeps the dim run of text.
  const prompt = (text: string) => {
    separate(true)
    const body = markdown(ui, text.length > 1200 ? `${text.slice(0, 1199)}…` : text,
      fullTrace ? {} : { dimColor: true }, '› ', columns)
    if (fullTrace) lines.push(Box({ flexDirection: 'column', width: columns, backgroundColor: BRIEF, children: body }))
    else lines.push(...body)
  }
  const files = () => {
    for (const file of data.files.slice(0, 3)) {
      const counts = ` (+${file.additions ?? '?'} −${file.deletions ?? '?'})`
      add(`✎ ${shortPath(file.path, Math.max(1, columns - counts.length - 2))}${counts}`)
    }
    if (data.files.length > 3) add(`+${data.files.length - 3} more`, { dimColor: true })
  }
  if (result) {
    if (data.lastMessage?.kind === 'reasoning') prose(data.lastMessage.text, { dimColor: true })
    else if (data.lastMessage) {
      separate(true)
      lines.push(...markdown(ui, data.lastMessage.text, {}, '', columns))
    }
    files()
    for (const agent of agentSummaries(data)) {
      add(agent.text, { dimColor: true })
      if (agent.detail) add(`    ${agent.detail}`, { dimColor: true })
    }
    return tree()
  }
  const { opening, grouped, newest, from } = buildTraceEntries(data, columns, maxTail, rows, fullTrace)
  if (fullTrace && opening) prompt(opening)
  if (data.pendingQuestion) {
    prose(`? ${data.pendingQuestion.text}`, { color: 'magenta', bold: true })
    lines.push(Text({ dimColor: true, wrap: 'truncate-end', children: clip(waiting(data.pendingQuestion.openedAt, data.pendingQuestion.expiresAt, now), columns) }))
  }
  for (const command of data.activeCommands.filter(command => !command.agentThreadId).slice(0, 3)) {
    separate(false)
    lines.push(Text({ wrap: 'truncate-middle', children: `$ ${clean(command.command).replaceAll('\n', ' ')} · ${elapsed(command.startedAt, now)}` }))
  }
  files()
  if (grouped.length && !hasContent) lines.push(Text({ children: ' ' }))
  const typeOf = (event: LiveView['tail'][number]) => String(event.type ?? '')
  const commandRow = (event: TailRow, indent = '') => {
    const interaction = event.type === 'command.interaction'
    const completed = event.type === 'command.completed'
    const failed = event.status === 'failed'
    const color = completed ? failed ? 'red' : event.exitCode == null ? 'gray' : event.exitCode === 0 ? 'green' : 'red' : undefined
    const suffix = completed && event.durationMs != null ? ` · ${duration(event.durationMs)}` : ''
    lines.push(Text({ wrap: 'truncate-middle', children: [
      Text({ color, children: `${indent}${completed ? '● ' : ''}` }),
      Text({ dimColor: true, children: interaction ? 'stdin › ' : '$ ' }),
      Text({ children: interaction ? interactionText(event.text) : commandText(event.text) }),
      ...(completed && event.exitCode != null && event.exitCode !== 0
        ? [Text({ color: 'red', children: ` · exit ${event.exitCode}` })]
        : failed ? [Text({ color: 'red', children: ' · failed' })] : []),
      Text({ dimColor: true, children: suffix }),
    ] }))
  }
  const fileRow = (file: NonNullable<TailRow['files']>[number], color: string, failed: boolean, indent = '') => {
    const verb = FILE_VERBS[file.kind] ?? 'Edit'
    const counts = file.additions == null ? [] : [` +${file.additions}`, ` −${file.deletions ?? 0}`]
    const room = columns - indent.length - 4 - verb.length - counts.join('').length - (failed ? 9 : 0)
    lines.push(Text({ wrap: 'truncate-end', children: [
      Text({ color, children: `${indent}● ` }),
      Text({ bold: true, children: verb }),
      Text({ children: `(${shortPath(file.path, Math.max(12, room))})` }),
      ...(counts.length ? [Text({ color: 'green', children: counts[0] }), Text({ color: 'red', children: counts[1] })] : []),
      ...(failed ? [Text({ color: 'red', children: ' · failed' })] : []),
    ] }))
  }
  const toolRow = (event: TailRow, indent = '') => {
    const failed = failedTool(event)
    add(`${indent}● ${toolTitle(event.text, columns)}`, { color: failed ? 'red' : undefined, dimColor: !failed })
    if (failed && event.output) for (const line of clean(event.output).split('\n').map(part => part.trim()).filter(Boolean).slice(0, 3)) {
      lines.push(Text({ dimColor: true, wrap: 'truncate-end', children: `${indent}  ${line}` }))
    }
  }
  // A fold's first row. Where the caller can take a press (the tasks pane),
  // the words are a button that opens the fold into its rows and closes it
  // again; elsewhere the row is plain text. Answers whether it is open.
  const foldHead = (key: string, color: string, label: string, rest: ReturnType<typeof Text>[], dim = false, styled?: ReturnType<typeof Text>[]) => {
    const dot = Text({ color: dim ? undefined : color, dimColor: dim, children: '● ' })
    if (!fold) {
      lines.push(Text({ dimColor: dim, wrap: 'truncate-end', children: [dot, ...(styled ?? [Text({ children: label })]), ...rest] }))
      return false
    }
    const open = fold.isOpen(key)
    lines.push(Box({ flexDirection: 'row', children: [
      dot,
      fold.Button({ key: `codex_fold_${key}`, plain: true, label, dimColor: dim, onPress: () => fold.toggle(key) }),
      Text({ wrap: 'truncate-end', children: [...rest, Text({ dimColor: true, children: open ? ' ▾' : ' ▸' })] }),
    ] }))
    return open
  }
  grouped.forEach((event, index) => {
    const type = typeOf(event)
    entry = true
    if (type === 'agent.summary') {
      add(event.text, { dimColor: true })
      if (event.output) add(`    ${event.output}`, { dimColor: true })
      return
    }
    if (type === 'question.resolved') {
      separate(true)
      lines.push(communicationTree(ui, 'reply', event.answer || 'answer delivered', columns))
      return
    }
    if (type === 'director.notified') {
      separate(true)
      lines.push(communicationTree(ui, 'notification', event.text.replace(/^notify_director:\s*/, ''), columns))
      return
    }
    if (type === 'control.message.updated') {
      separate(true)
      const match = /^director → (steer|queue|interrupt|message): /.exec(event.text)
      const kind = (match?.[1] ?? 'message') as 'steer' | 'queue' | 'interrupt' | 'message'
      lines.push(communicationTree(ui, kind, match ? event.text.slice(match[0].length) : event.text, columns))
      return
    }
    if (type === 'round.ended') {
      add(event.text, { dimColor: true })
      return
    }
    if (type === 'wait.group') {
      const items = event.items!
      const active = index === grouped.length - 1 && !isOver(data)
      const checks = items.filter(item => checkTask(item) !== null).length
      const spent = elapsed(items[0]!.at, active ? now : Date.parse(items.at(-1)!.at))
      add(`● Waiting for background ${event.text} · ${checks} ${checks === 1 ? 'check' : 'checks'} · ${spent}${active ? '…' : ''}`, { dimColor: !active })
      return
    }
    if (type === 'work.group') {
      const items = event.items!
      separate(false)
      const active = index === grouped.length - 1 && !isOver(data)
      const { label, added, removed, failed, counts } = summarizeWorkGroup(items, active)
      const elapsedMs = now - Date.parse(items[0]!.at)
      const countAt = counts ? label.indexOf(counts) : -1
      const styled = countAt < 0 ? undefined : [
        Text({ children: label.slice(0, countAt) }),
        ...(added ? [Text({ color: 'green', children: ` +${added}` })] : []),
        ...(removed ? [Text({ color: 'red', children: ` -${removed}` })] : []),
        Text({ children: label.slice(countAt + counts.length) }),
      ]
      const open = foldHead(event.foldKey!, active ? 'gray' : 'green', label,
        [Text({ dimColor: true, children: `${failed ? ' · failed' : ''}${active ? `${Number.isFinite(elapsedMs) && elapsedMs >= 2000 ? ` · ${duration(elapsedMs)}` : ''}…` : ''}` })], !active, styled)
      if (open) for (const item of items) {
        if (isQuietCommand(item)) commandRow(item, '    ')
        else if (isFileRow(item)) for (const file of item.files!) fileRow(file, item.status === 'failed' ? 'red' : item.status === 'completed' ? 'green' : 'gray', item.status === 'failed', '    ')
        else toolRow(item, '    ')
      }
      else if (active) {
        const newest = items.at(-1)!
        const detail = isQuietCommand(newest)
          ? newest.type === 'command.interaction' ? `stdin › ${interactionText(newest.text)}` : `$ ${commandText(newest.text)}`
          : isFileRow(newest) ? newest.files!.map(file => file.path.split('/').at(-1)).reverse().join(', ') : toolTitle(newest.text, columns)
        lines.push(Text({ dimColor: true, wrap: 'truncate-middle', children: clip(`  ⎿  ${detail}`, columns) }))
      }
      return
    }
    if (type.startsWith('command')) {
      separate(false)
      commandRow(event)
      return
    }
    const prefix = type.startsWith('message') ? '›' : type.startsWith('reasoning') ? '…' : type.startsWith('question') ? '?' : (type.startsWith('director') || type.startsWith('control.message')) ? '→' : type.startsWith('file') ? '✎' : ''
    const color = /error|failed/.test(type) ? 'red' : type.startsWith('question') ? 'magenta' : (type.startsWith('director') || type.startsWith('control.message')) ? 'cyan' : undefined
    // An earlier message in a full trace is drawn whole from its body; its
    // text is the short preview a one-row card has room for.
    const text = fullTrace && index === newest ? data.lastMessage!.text.slice(Math.min(from, data.lastMessage!.text.length))
      : fullTrace && event.body != null ? event.body : event.text.replace(/^(assistant|reasoning|notify_director):\s*/, '')
    const props = { color, dimColor: type === 'source.warning' || type.startsWith('reasoning') || (!prefix && !color) }
    if (type.startsWith('message')) {
      separate(true)
      // The "still writing" marker only belongs on a row nothing has followed:
      // below a tool the message has visibly paused, and the ellipsis there
      // reads as the end of the trace rather than the end of that row. A
      // thread with no active round is not writing anything, whatever its last
      // row is -- dropping the terminal event left the marker on a finished
      // trace, because the message had become the row nothing followed.
      lines.push(...markdown(ui, text, props, `${prefix} `, columns,
        index === newest && index === grouped.length - 1 && type.endsWith('.delta') && !isOver(data)))
    } else if (type.startsWith('tool.')) toolRow(event)
    else if (PROSE.test(type)) prose(`${prefix} ${text}`.trimStart(), props, /^(reasoning|question|director|control\.message)/.test(type))
    else add(`${prefix} ${text}`.trimStart(), props)
  })
  if (compacting) {
    entry = true
    add(`● Compacting context · ${elapsed(compacting, now)}…`, { color: 'cyan' })
  } else if (thinking) {
    entry = true
    add(`● Thinking · ${elapsed(thinking, now)}…`, { dimColor: true })
  }
  if (data.queuedPrompts?.length) {
    entry = true
    separate(true)
    for (const prompt of data.queuedPrompts) {
      const { sender, body } = paneSender(prompt.text)
      const tag = prompt.mode === 'steer' ? 'steer · 等 agy 当前步骤结束' : 'message · queued'
      const text = `◆ ↓ ${sender} ${tag}: ${body.replace(/\s+/gu, ' ').trim()}`
      const preview = clip(text, columns)
      lines.push(Text({ color: 'cyan', wrap: 'truncate-end', children: preview === text ? preview : `${clip(text, columns - 1)}…` }))
    }
  }
  return tree()
}
