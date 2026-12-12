import type { Elements } from 'claude-code'
import { clean, contextWindow, duration, elapsed, tokens, waiting } from '../live-tool-row/format.ts'
import {
  buildTraceEntries,
  checkTask,
  commandText,
  failedTool,
  FILE_VERBS,
  hasActiveRound,
  interactionText,
  isCompacting,
  isFileRow,
  isOver,
  isQuietCommand,
  latestRound,
  paneSender,
  PROSE,
  summarizeWorkGroup,
  toolTitle,
} from '../live-tool-row/trace-model.ts'
import type { LiveView, TailRow } from '../live-tool-row/trace-model.ts'

export type DesktopPaneView = LiveView & { queuedCount?: number }

export type DesktopPaneUI = Pick<Elements['desktop'], 'Box' | 'Text' | 'Button' | 'Markdown'>

export type DesktopFold = {
  isOpen: (key: string) => boolean
  toggle: (key: string) => void
}

export type DesktopComposer = {
  Input: Elements['desktop']['Input']
  key: string
  value: string
  sending?: 'steer' | 'queue' | 'interrupt'
  notice?: { text: string; error?: boolean }
  onInput: (value: string) => void
  onSubmit: (value: string) => void
  onSend?: () => void
}

export type DesktopPaneModel = {
  threads: DesktopPaneView[]
  now: number
  rows?: number
  minRows?: number
  frozen?: DesktopPaneView
  selected: string | null
  onSelect: (recordId: string) => void
  background?: string
  fold?: DesktopFold
  composer?: DesktopComposer
}

export const DESKTOP_TOP_KEY = 'codex_desktop_top'

const TAIL = 200
const CARD_MAX_LINES = 6
const CARD_MAX_CHARS = 420
const CARD_COLLAPSED_CHARS = 360
const CARD_BG = '#8080801a'

const STATUS_DOT: Record<LiveView['status'], string> = {
  queued: 'warning',
  running: 'claude',
  'waiting-for-answer': 'warning',
  completed: 'success',
  failed: 'error',
  cancelled: 'inactive',
}

const statusTextColor = (status: string) => status === 'failed' ? 'error' : status === 'waiting-for-answer' ? 'warning' : undefined
const statusWord = (status: string) => status === 'waiting-for-answer' ? 'waiting' : status
const shorten = (text: string, limit: number) => text.length <= limit ? text : `${text.slice(0, limit)}…`

function collapseText(text: string): { preview: string; truncated: boolean } {
  const lines = text.split('\n')
  if (lines.length > CARD_MAX_LINES) return { preview: `${lines.slice(0, CARD_MAX_LINES).join('\n').trimEnd()}…`, truncated: true }
  if (text.length > CARD_MAX_CHARS) return { preview: `${text.slice(0, CARD_COLLAPSED_CHARS).trimEnd()}…`, truncated: true }
  return { preview: text, truncated: false }
}

export function formatQuestion(raw: string): string {
  const stripped = clean(raw).replace(/^(?:Question\s+)?request=\S+(?:\s+ids=\S+)?:\s*/i, '').trim()
  if (!stripped) return ''
  const blocks: string[] = []
  for (const rawPart of stripped.split(/\s+\|\s+/)) {
    const part = rawPart.trim()
    if (!part) continue
    const tagged = /^\[([^\]]+)\]\s*([\s\S]*)$/.exec(part)
    if (tagged && /_other$/i.test(tagged[1]!)) continue
    const body = (tagged ? tagged[2]! : part).trim()
    if (!body || /^Optional free-form answer to:/i.test(body)) continue
    const optMatch = /^(.*?)(?:^|\s)Options:\s*(.+?)\.?$/s.exec(body)
    if (!optMatch) {
      blocks.push(body)
      continue
    }
    const stem = optMatch[1]!.trim()
    const rawOpts = optMatch[2]!.trim()
    const sep = rawOpts.includes(';') ? /;\s*/ : rawOpts.includes('；') ? /；\s*/ : null
    const opts = (sep ? rawOpts.split(sep) : [rawOpts]).map(opt => opt.replace(/[。.]$/, '').trim()).filter(Boolean)
    const list = opts.map(opt => `- ${opt}`).join('\n')
    blocks.push(stem ? `${stem}\n\n${list}` : list)
  }
  return blocks.join('\n\n') || stripped
}

export function formatAnswer(raw: string): string {
  const cleaned = clean(raw).trim()
  if (!cleaned) return ''
  const entries: { id: string; value: string }[] = []
  for (const line of cleaned.split('\n')) {
    const match = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line)
    if (match) entries.push({ id: match[1]!, value: match[2]! })
    else if (entries.length) entries[entries.length - 1]!.value += `\n${line}`
    else entries.push({ id: '', value: line })
  }

  const notes: string[] = []
  const main = new Map<string, string>()
  const others: { base: string; value: string }[] = []
  const splitNote = (text: string) => {
    const match = /^(.*?)(?:^|[\s\n])user_note:\s*([\s\S]+)$/i.exec(text)
    if (!match) return text.trim()
    const note = match[2]!.trim()
    if (note) notes.push(note)
    return match[1]!.trim()
  }

  for (const entry of entries) {
    if (entry.id.toLowerCase() === 'user_note') {
      const note = entry.value.trim()
      if (note) notes.push(note)
      continue
    }
    const rest = splitNote(entry.value)
    if (/_other$/i.test(entry.id)) {
      if (rest) others.push({ base: entry.id.replace(/_other$/i, ''), value: rest })
    } else if (rest) {
      main.set(entry.id, rest)
    }
  }

  const extras: string[] = []
  for (const { base, value } of others) {
    const primary = main.get(base)
    if (!primary) {
      extras.push(value)
      continue
    }
    const rem = value.startsWith(primary)
      ? value.slice(primary.length).replace(/^[\s。.,，、:;—–-]+/, '').trim()
      : value
    if (rem && rem !== primary) extras.push(rem)
  }

  const answers = [...main.entries()]
  const blocks: string[] = []
  if (answers.length === 1) {
    blocks.push(answers[0]![1])
  } else if (answers.length > 1) {
    blocks.push(answers.map(([id, value]) => /^q\d+$/i.test(id) || !id ? `- ${value}` : `- **${id}**: ${value}`).join('\n'))
  }
  blocks.push(...extras, ...notes)
  return blocks.join('\n\n') || cleaned
}

// Wrapping a plain Button's content in a Box makes Desktop draw it as a card
// button (0px horizontal padding, full width) so its left edge aligns with prose.
function alignedButton(
  ui: DesktopPaneUI,
  key: string,
  label: string,
  onPress: () => void,
  content: ReturnType<DesktopPaneUI['Box']> | ReturnType<DesktopPaneUI['Text']>,
  dimColor?: boolean,
) {
  return ui.Button({
    key,
    plain: true,
    label,
    ...(dimColor !== undefined ? { dimColor } : {}),
    onPress,
    children: [ui.Box({ flexDirection: 'column', children: [content] })],
  })
}

// A bare pipe inside a cell's code span counts as a column edge, and a row with
// the wrong number of columns turns the whole table into plain text.
function escapeTablePipes(text: string): string {
  let fenced = false
  return text.split('\n').map(line => {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced
    if (fenced || !/^\s*\|/.test(line)) return line
    return line.replace(/`[^`]+`/g, code => code.replace(/(?<!\\)\|/g, '\\|'))
  }).join('\n')
}

function card(
  ui: DesktopPaneUI,
  fold: DesktopFold | undefined,
  foldKey: string,
  source: string,
  text: string,
  options: { sourceColor?: string; footer?: string } = {},
) {
  const { Box, Text, Markdown } = ui
  const cleaned = clean(text)
  const { preview, truncated } = collapseText(cleaned)
  const open = truncated && fold ? fold.isOpen(`msg_${foldKey}`) : false
  const shown = open || !truncated ? cleaned : preview
  const toggleLabel = open ? 'Show less' : 'Show more'
  return Box({
    flexDirection: 'column',
    borderStyle: 'round',
    borderColor: 'promptBorder',
    borderDimColor: true,
    backgroundColor: CARD_BG,
    paddingY: 'sm',
    paddingX: 'md',
    gap: 'xs',
    children: [
      Text({ size: 'caption', color: options.sourceColor, dimColor: !options.sourceColor, children: source }),
      Markdown({ text: escapeTablePipes(shown) }),
      ...(options.footer ? [Text({ size: 'caption', dimColor: true, tabular: true, children: options.footer })] : []),
      ...(truncated && fold
        ? [alignedButton(ui, `codex_fold_msg_${foldKey}`, toggleLabel, () => fold.toggle(`msg_${foldKey}`), Text({ size: 'footnote', dimColor: true, children: toggleLabel }))]
        : []),
    ],
  })
}

function planBlock(ui: DesktopPaneUI, data: LiveView) {
  if (isOver(data)) return []
  const { Box, Text } = ui
  const entries = data.plan?.entries ?? []
  const done = entries.filter(step => step.status === 'completed').length
  if (!entries.length) {
    const text = data.plan?.markdown || data.plan?.uri
    return text ? [Box({ flexDirection: 'column', children: [Text({ size: 'footnote', weight: 'medium', dimColor: true, children: 'Plan' }), Text({ dimColor: true, wrap: 'wrap', children: clean(text) })] })] : []
  }
  if (done === entries.length) return []
  return [Box({
    flexDirection: 'column',
    children: [
      Text({ size: 'footnote', weight: 'medium', dimColor: true, tabular: true, wrap: 'truncate-end', maxLines: 1, children: `Plan · ${done}/${entries.length}${data.plan?.markdown ? `: ${data.plan.markdown}` : ''}` }),
      ...entries.map(step => {
        const mark = step.status === 'completed' ? '✓ ' : step.status === 'in_progress' ? '● ' : '○ '
        const markColor = step.status === 'completed' ? 'success' : step.status === 'in_progress' ? 'claude' : undefined
        return Text({
          wrap: 'truncate-end',
          maxLines: 1,
          children: [
            Text({ color: markColor, dimColor: !markColor, children: mark }),
            Text({ weight: step.status === 'in_progress' ? 'medium' : 'regular', dimColor: step.status !== 'in_progress', children: step.content }),
          ],
        })
      }),
    ],
  })]
}

function statusRow(ui: DesktopPaneUI, data: LiveView, now: number, keepWhenOver = false) {
  const over = isOver(data)
  if (over && !keepWhenOver) return []
  const { Text } = ui
  const current = latestRound(data)
  const usage = current?.usage ?? data.usage
  const startedAt = current?.startedAt ?? data.startedAt
  const counted = usage.inputTokens > 0 || usage.outputTokens > 0 || usage.cachedInputTokens > 0
  const { contextUsed, contextSize } = data.usage
  const context = contextUsed == null
    ? ''
    : `${tokens(contextUsed)}${contextSize != null && contextSize > 0 ? `/${contextWindow(contextSize)} (${Math.round(contextUsed / contextSize * 100)}%)` : ''}`
  const compacting = !over && isCompacting(data)
  const thinking = !over && !compacting && Boolean(data.thinkingSince)
  const stalled = data.status === 'running' && data.tail.length && !thinking && !compacting ? now - Date.parse(data.tail.at(-1)!.at) : 0
  const word = statusWord(data.status)
  const summary = data.activitySummary?.trim()
  const action = over
    ? word[0]!.toUpperCase() + word.slice(1)
    : compacting
      ? 'Compacting context'
      : data.status === 'waiting-for-answer'
        ? 'Waiting for answer'
        : summary
          ? summary
          : thinking
            ? 'Thinking'
            : 'Working'
  const endMs = over ? Date.parse(current?.endedAt ?? data.endedAt ?? '') : now
  const metrics = [
    elapsed(startedAt, Number.isFinite(endMs) ? endMs : now),
    counted ? `↓${tokens(usage.outputTokens)}` : '',
    context,
    stalled > 120000 ? `no progress ${Math.floor(stalled / 60000)}m` : '',
  ].filter(Boolean).join(' · ')
  const actionColor = statusTextColor(data.status)
  return [Text({
    size: 'footnote',
    wrap: 'truncate-end',
    maxLines: 1,
    children: [
      Text({ color: STATUS_DOT[data.status] ?? 'inactive', children: '● ' }),
      Text({ color: actionColor, dimColor: !actionColor, children: action }),
      ...(metrics ? [Text({ dimColor: true, tabular: true, children: ` · ${metrics}` })] : []),
    ],
  })]
}

function traceNodes(ui: DesktopPaneUI, data: LiveView, now: number, fold?: DesktopFold) {
  const { Box, Text, Markdown } = ui
  const nodes: ReturnType<DesktopPaneUI['Box']>[] = []
  const { opening, grouped, newest, from } = buildTraceEntries(data, undefined, TAIL, undefined, true)
  const pendingId = data.pendingQuestion?.requestId
  let pendingRaw: string | null = null

  if (opening) {
    nodes.push(card(ui, fold, 'brief_0', 'Brief', shorten(opening, 1200)))
  }

  const commandRow = (event: TailRow, nested = false) => {
    const interaction = event.type === 'command.interaction'
    const completed = event.type === 'command.completed'
    const failed = event.status === 'failed' || (completed && event.exitCode != null && event.exitCode !== 0)
    const suffix = completed && event.durationMs != null ? ` · ${duration(event.durationMs)}` : ''
    return Text({
      size: nested ? 'caption' : 'footnote',
      mono: true,
      wrap: 'truncate-end',
      maxLines: 1,
      children: [
        Text({ dimColor: true, children: interaction ? 'stdin › ' : '$ ' }),
        Text({ dimColor: nested && !failed, children: interaction ? interactionText(event.text) : commandText(event.text) }),
        ...(completed && event.exitCode != null && event.exitCode !== 0
          ? [Text({ color: 'error', children: ` · exit ${event.exitCode}` })]
          : event.status === 'failed' ? [Text({ color: 'error', children: ' · failed' })] : []),
        ...(suffix ? [Text({ dimColor: true, tabular: true, children: suffix })] : []),
      ],
    })
  }

  const fileItemRow = (file: NonNullable<TailRow['files']>[number], failed: boolean) =>
    Text({
      size: 'caption',
      mono: true,
      wrap: 'truncate-end',
      maxLines: 1,
      children: [
        Text({ weight: 'medium', dimColor: !failed, children: FILE_VERBS[file.kind] ?? 'Edit' }),
        Text({ dimColor: true, children: `(${file.path})` }),
        ...(file.additions != null ? [Text({ color: 'diffAdded', children: ` +${file.additions}` }), Text({ color: 'diffRemoved', children: ` -${file.deletions ?? 0}` })] : []),
        ...(failed ? [Text({ color: 'error', children: ' · failed' })] : []),
      ],
    })

  const toolItemRow = (event: TailRow, nested = false) => {
    const failed = failedTool(event)
    const out = [Text({
      size: nested ? 'caption' : 'footnote',
      mono: nested,
      dimColor: !failed,
      wrap: 'truncate-end',
      maxLines: 1,
      children: failed ? [Text({ children: `${toolTitle(event.text)} ` }), Text({ color: 'error', children: '· failed' })] : toolTitle(event.text),
    })]
    if (failed && event.output) {
      for (const line of clean(event.output).split('\n').map(part => part.trim()).filter(Boolean).slice(0, 3)) {
        out.push(Text({ size: 'caption', mono: true, dimColor: true, wrap: 'truncate-end', maxLines: 1, children: line }))
      }
    }
    return out
  }

  grouped.forEach((event, index) => {
    const type = String(event.type ?? '')
    const itemKey = event.positionSeq ?? event.seq ?? String(index)

    if (type === 'agent.summary') {
      const lines = [Text({ size: 'footnote', dimColor: true, wrap: 'truncate-end', maxLines: 1, children: event.text.replace(/^⇢\s*/, 'Sub-agent · ') })]
      if (event.output) lines.push(Text({ size: 'caption', dimColor: true, wrap: 'truncate-end', maxLines: 1, children: event.output }))
      nodes.push(Box({ flexDirection: 'column', children: lines }))
      return
    }

    if (type === 'question.opened') {
      if (pendingId && event.text.includes(`request=${pendingId}`)) {
        pendingRaw = event.text
        return
      }
      nodes.push(card(ui, fold, `q_${itemKey}`, 'Question', formatQuestion(event.text), { sourceColor: 'warning' }))
      return
    }

    if (type === 'question.resolved') {
      nodes.push(card(ui, fold, `reply_${itemKey}`, 'Director reply', formatAnswer(event.answer || 'Answer delivered')))
      return
    }

    if (type === 'director.notified') {
      nodes.push(card(ui, fold, `notify_${itemKey}`, 'Executor notice', event.text.replace(/^notify_director:\s*/, '')))
      return
    }

    if (type === 'control.message.updated') {
      const match = /^director → (steer|queue|interrupt|message): /.exec(event.text)
      const kind = match?.[1] ?? 'message'
      const raw = match ? event.text.slice(match[0].length) : event.text
      const { sender, body } = paneSender(raw)
      nodes.push(card(ui, fold, `ctrl_${itemKey}`, `${sender} · ${kind}`, body))
      return
    }

    if (type === 'round.ended') {
      nodes.push(Text({ size: 'caption', dimColor: true, tabular: true, wrap: 'truncate-end', maxLines: 1, children: event.text.replace(/^✻\s*/, '') }))
      return
    }

    if (type === 'wait.group') {
      const items = event.items!
      const active = index === grouped.length - 1 && !isOver(data)
      const checks = items.filter(item => checkTask(item) !== null).length
      const spent = elapsed(items[0]!.at, active ? now : Date.parse(items.at(-1)!.at))
      nodes.push(Text({ size: 'footnote', dimColor: !active, tabular: true, wrap: 'truncate-end', maxLines: 1, children: `Waiting for background ${event.text} · ${checks} ${checks === 1 ? 'check' : 'checks'} · ${spent}${active ? '…' : ''}` }))
      return
    }

    if (type === 'work.group') {
      const items = event.items!
      const active = index === grouped.length - 1 && !isOver(data)
      const { label, added, removed, failed, counts } = summarizeWorkGroup(items, active)
      const elapsedMs = now - Date.parse(items[0]!.at)
      const elapsedSuffix = active ? `${Number.isFinite(elapsedMs) && elapsedMs >= 2000 ? ` · ${duration(elapsedMs)}` : ''}…` : ''
      const foldKey = event.foldKey ?? itemKey
      const open = fold ? fold.isOpen(foldKey) : false
      const countAt = counts ? label.indexOf(counts) : -1
      const labelParts = countAt < 0
        ? [Text({ children: label })]
        : [
            Text({ children: label.slice(0, countAt) }),
            ...(added ? [Text({ color: 'diffAdded', children: ` +${added}` })] : []),
            ...(removed ? [Text({ color: 'diffRemoved', children: ` -${removed}` })] : []),
            Text({ children: label.slice(countAt + counts.length) }),
          ]
      const headText = Text({
        size: 'footnote',
        dimColor: !active,
        wrap: 'truncate-end',
        maxLines: 1,
        children: [
          ...labelParts,
          ...(failed ? [Text({ color: 'error', children: ' · failed' })] : []),
          ...(elapsedSuffix ? [Text({ dimColor: true, tabular: true, children: elapsedSuffix })] : []),
          ...(fold ? [Text({ dimColor: true, children: open ? ' ▾' : ' ›' })] : []),
        ],
      })
      const head = fold ? alignedButton(ui, `codex_fold_${foldKey}`, label, () => fold.toggle(foldKey), headText, !active) : headText
      const groupRows = [head]
      if (open) {
        const expanded: ReturnType<DesktopPaneUI['Text']>[] = []
        for (const item of items) {
          if (isQuietCommand(item)) expanded.push(commandRow(item, true))
          else if (isFileRow(item)) for (const file of item.files!) expanded.push(fileItemRow(file, item.status === 'failed'))
          else expanded.push(...toolItemRow(item, true))
        }
        groupRows.push(Box({ flexDirection: 'column', paddingLeft: 'sm', children: expanded }))
      } else if (active) {
        const latest = items.at(-1)!
        const detail = isQuietCommand(latest)
          ? latest.type === 'command.interaction' ? `stdin › ${interactionText(latest.text)}` : `$ ${commandText(latest.text)}`
          : isFileRow(latest) ? latest.files!.map(file => file.path.split('/').at(-1)).reverse().join(', ') : toolTitle(latest.text)
        groupRows.push(Box({ paddingLeft: 'sm', children: [Text({ size: 'caption', mono: true, dimColor: true, wrap: 'truncate-end', maxLines: 1, children: detail })] }))
      }
      nodes.push(Box({ flexDirection: 'column', children: groupRows }))
      return
    }

    if (type.startsWith('command')) {
      nodes.push(commandRow(event, false))
      return
    }

    const text = index === newest
      ? data.lastMessage!.text.slice(Math.min(from, data.lastMessage!.text.length))
      : event.body != null ? event.body : event.text.replace(/^(assistant|reasoning|notify_director):\s*/, '')

    if (type.startsWith('message')) {
      nodes.push(Markdown({ text: escapeTablePipes(clean(text)) }))
      return
    }

    if (type.startsWith('tool.')) {
      nodes.push(Box({ flexDirection: 'column', children: toolItemRow(event, false) }))
      return
    }

    const color = /error|failed/.test(type) ? 'error' : undefined
    const dimColor = type === 'source.warning' || type.startsWith('reasoning') || !color
    nodes.push(PROSE.test(type)
      ? Text({ color, dimColor, wrap: 'wrap', children: clean(text) })
      : Text({ size: 'footnote', color, dimColor, wrap: 'truncate-end', maxLines: 1, children: clean(text) }))
  })

  if (data.queuedPrompts?.length) {
    data.queuedPrompts.forEach((prompt, idx) => {
      const { sender, body } = paneSender(prompt.text)
      const source = prompt.mode === 'steer' ? `${sender} · steer (waiting for step)` : `${sender} · queued`
      nodes.push(card(ui, fold, `queued_${prompt.seq ?? prompt.id ?? idx}`, source, body))
    })
  }

  if (data.pendingQuestion) {
    const qText = formatQuestion(pendingRaw ?? data.pendingQuestion.text)
    nodes.push(card(ui, fold, `pending_${data.pendingQuestion.requestId}`, 'Waiting for answer', qText, {
      sourceColor: 'warning',
      footer: waiting(data.pendingQuestion.openedAt, data.pendingQuestion.expiresAt, now),
    }))
  }

  return nodes
}

function taskList(
  ui: DesktopPaneUI,
  threads: DesktopPaneView[],
  focusedId: string,
  onSelect: (recordId: string) => void,
) {
  const { Box, Text } = ui
  return Box({
    flexDirection: 'column',
    children: threads.map(data => {
      const recordId = data.recordId ?? data.jobId
      const isFocused = recordId === focusedId
      const executor = data.executor?.label ?? 'Codex'
      const config = [data.model, data.effort].filter(Boolean).join(' ')
      const statusLabel = statusWord(data.status)
      const queued = data.queuedCount ? `${data.queuedCount} queued` : ''
      const dotColor = STATUS_DOT[data.status] ?? 'inactive'
      const stateColor = statusTextColor(data.status)
      const terminalStatus = data.status === 'queued' && queued ? queued : statusLabel
      const accessibleLabel = [data.label, executor, config, data.status !== 'queued' ? queued : '', data.foreign ? 'other' : '', terminalStatus].filter(Boolean).join(' · ')
      const row = Text({
        wrap: 'truncate-end',
        maxLines: 1,
        children: [
          Text({ color: dotColor, children: '● ' }),
          Text({ weight: isFocused ? 'semibold' : 'regular', dimColor: !isFocused, children: data.label }),
          Text({ dimColor: true, children: ` · ${executor}` }),
          ...(config ? [Text({ dimColor: true, children: ` · ${config}` })] : []),
          ...(data.status !== 'queued' && queued ? [Text({ dimColor: true, children: ` · ${queued}` })] : []),
          ...(data.foreign ? [Text({ dimColor: true, children: ' · other' })] : []),
          Text({ dimColor: true, children: ' · ' }),
          Text({ color: stateColor, dimColor: !stateColor, children: terminalStatus }),
        ],
      })
      return alignedButton(ui, `codex_tab_${recordId}`, accessibleLabel, () => onSelect(recordId), row, !isFocused)
    }),
  })
}

function desktopComposer(ui: Pick<DesktopPaneUI, 'Box' | 'Text' | 'Button'>, composer: DesktopComposer, active: boolean) {
  const { Box, Text, Button } = ui
  const errorNotice = !composer.sending && composer.notice?.error ? composer.notice.text : null
  const placeholder = composer.sending
    ? `Sending (${composer.sending})…`
    : active
      ? 'Steer this task…'
      : 'Start a new round in this thread…'
  // Desktop draws a blue focus-visible ring outside the textarea. Keeping the
  // submit button outside the form and clipping the Input inside a
  // round-bordered Box hides all four sides and corners of that ring.
  return [
    Box({
      flexDirection: 'row',
      alignItems: 'flex-start',
      gap: 'xs',
      children: [
        Box({
          flexDirection: 'column',
          flexGrow: 1,
          flexShrink: 1,
          minWidth: 0,
          borderStyle: 'round',
          borderColor: '#00000000',
          padding: 0,
          overflow: 'hidden',
          children: [
            composer.Input({
              key: composer.key,
              value: composer.value,
              placeholder,
              rows: 2,
              onInput: composer.onInput,
              onSubmit: composer.onSubmit,
            }),
          ],
        }),
        Box({
          alignSelf: 'flex-start',
          flexShrink: 0,
          children: [
            Button({
              key: 'codex_btn_submit',
              label: '↑',
              onPress: () => composer.onSend ? composer.onSend() : composer.onSubmit(composer.value),
            }),
          ],
        }),
      ],
    }),
    ...(errorNotice ? [Text({ size: 'caption', color: 'error', wrap: 'wrap', children: errorNotice })] : []),
  ]
}

export function desktopPaneBody(ui: DesktopPaneUI, model: DesktopPaneModel) {
  const { Box, Text, Button } = ui
  const trimmedBackground = model.background?.trim()
  const backgroundColor = trimmedBackground && trimmedBackground !== 'transparent' ? trimmedBackground : undefined
  const frameProps = {
    flexDirection: 'column' as const,
    ...(backgroundColor ? { backgroundColor } : {}),
    ...(model.rows ? { minHeight: model.rows } : {}),
    paddingX: 'md' as const,
    paddingTop: 'sm' as const,
    paddingBottom: 2,
  }

  if (!model.threads.length) {
    return Box({
      ...frameProps,
      children: [Text({ color: 'subtle', children: 'No tasks dispatched from this session yet.' })],
    })
  }

  const focused = model.threads.find(data => (data.recordId ?? data.jobId) === model.selected) ?? model.threads[0]!
  const focusedId = focused.recordId ?? focused.jobId
  const bodySource = model.frozen ?? focused
  const trimmed: LiveView = {
    ...bodySource,
    activeCommands: [],
    lastMessage: bodySource.lastMessage ? { ...bodySource.lastMessage, text: shorten(bodySource.lastMessage.text, 40000) } : null,
    tail: bodySource.tail.map(event => ({ ...event, text: shorten(event.text, 40000) })),
  }

  const active = hasActiveRound(focused)
  const trace = traceNodes(ui, trimmed, model.now, model.fold)
  const plan = planBlock(ui, trimmed)
  const status = statusRow(ui, focused, model.now, Boolean(model.frozen))
  const list = taskList(ui, model.threads, focusedId, model.onSelect)
  const composerBlock = model.composer ? desktopComposer(ui, model.composer, active) : []

  const visibleRows = model.rows ?? 0
  const padded = Boolean(model.minRows && model.minRows > visibleRows)
  // Desktop's eq() measures only [data-press-key] buttons into `keyed`. Kept
  // mounted while a task is active or padded so the key is already measured
  // before the first bucketed render probes it.
  const topAnchor = active || padded
    ? [Box({
        position: 'absolute',
        top: 0,
        left: 0,
        width: 1,
        height: 0,
        overflow: 'hidden',
        children: [Button({ key: DESKTOP_TOP_KEY, plain: true, label: '', onPress: () => {} })],
      })]
    : []

  const inner = Box({
    ...frameProps,
    gap: 'lg',
    children: [
      Box({ flexDirection: 'column', flexGrow: 1, gap: 'md', children: [...topAnchor, ...trace, ...plan, ...status] }),
      Box({ flexDirection: 'column', flexShrink: 0, gap: 'md', children: [list, ...composerBlock] }),
    ],
  })

  if (!padded) return inner
  // Hold the 1-screen inner viewport at the foot of the padded bucket so trace
  // stays top-aligned inside the visible window even if content shrinks below
  // one screen, while overflowing content still grows upward without jitter.
  return Box({
    flexDirection: 'column',
    ...(backgroundColor ? { backgroundColor } : {}),
    minHeight: model.minRows,
    justifyContent: 'flex-end',
    children: [inner],
  })
}
