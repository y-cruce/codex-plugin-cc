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
}

export type DesktopPaneModel = {
  threads: DesktopPaneView[]
  now: number
  selected: string | null
  onSelect: (recordId: string) => void
  background?: string
  fold?: DesktopFold
  composer?: DesktopComposer
}

const TAIL = 200
const BUBBLE_MAX_LINES = 6
const BUBBLE_MAX_CHARS = 420
const BUBBLE_COLLAPSED_CHARS = 360

const STATUS_DOT: Record<LiveView['status'], string> = {
  queued: 'warning',
  running: 'claude',
  'waiting-for-answer': 'warning',
  completed: 'success',
  failed: 'error',
  cancelled: 'inactive',
}

function statusTextColor(status: string): string | undefined {
  if (status === 'failed') return 'error'
  if (status === 'waiting-for-answer') return 'warning'
  return undefined
}

function statusWord(status: string): string {
  return status === 'waiting-for-answer' ? 'waiting' : status
}

function shorten(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit)}…`
}

function collapseText(text: string): { preview: string; truncated: boolean } {
  const lines = text.split('\n')
  if (lines.length > BUBBLE_MAX_LINES) {
    return { preview: `${lines.slice(0, BUBBLE_MAX_LINES).join('\n').trimEnd()}…`, truncated: true }
  }
  if (text.length > BUBBLE_MAX_CHARS) {
    return { preview: `${text.slice(0, BUBBLE_COLLAPSED_CHARS).trimEnd()}…`, truncated: true }
  }
  return { preview: text, truncated: false }
}

function bubble(
  ui: DesktopPaneUI,
  fold: DesktopFold | undefined,
  foldKey: string,
  text: string,
  options: { source?: string; markdown?: boolean } = {},
) {
  const { Box, Text, Button, Markdown } = ui
  const cleaned = clean(text)
  const { preview, truncated } = collapseText(cleaned)
  const open = truncated && fold ? fold.isOpen(`msg_${foldKey}`) : false
  const shown = open || !truncated ? cleaned : preview
  const body = options.markdown
    ? Markdown({ text: shown })
    : Text({
        wrap: 'wrap',
        children: options.source
          ? [Text({ size: 'caption', dimColor: true, children: `${options.source}  ` }), shown]
          : shown,
      })
  return Box({
    flexDirection: 'column',
    backgroundColor: 'userMessageBackground',
    paddingX: 'sm',
    paddingY: 'xs',
    gap: 'xs',
    children: [
      body,
      ...(truncated && fold
        ? [Button({
            key: `codex_fold_msg_${foldKey}`,
            plain: true,
            label: open ? 'Show less' : 'Show more',
            dimColor: true,
            onPress: () => fold.toggle(`msg_${foldKey}`),
          })]
        : []),
    ],
  })
}

function planBlock(ui: DesktopPaneUI, data: LiveView) {
  const { Box, Text } = ui
  if (isOver(data)) return []
  const entries = data.plan?.entries ?? []
  const done = entries.filter(step => step.status === 'completed').length
  if (!entries.length) {
    const text = data.plan?.markdown || data.plan?.uri
    return text
      ? [Box({
          flexDirection: 'column',
          children: [
            Text({ size: 'footnote', weight: 'medium', dimColor: true, children: 'Plan' }),
            Text({ dimColor: true, wrap: 'wrap', children: clean(text) }),
          ],
        })]
      : []
  }
  if (done === entries.length) return []
  return [Box({
    flexDirection: 'column',
    children: [
      Text({
        size: 'footnote',
        weight: 'medium',
        dimColor: true,
        tabular: true,
        wrap: 'truncate-end',
        maxLines: 1,
        children: `Plan · ${done}/${entries.length}${data.plan?.markdown ? `: ${data.plan.markdown}` : ''}`,
      }),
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

function statusRow(ui: DesktopPaneUI, data: LiveView, now: number) {
  if (isOver(data)) return []
  const { Box, Text } = ui
  const current = latestRound(data)
  const usage = current?.usage ?? data.usage
  const startedAt = current?.startedAt ?? data.startedAt
  const counted = usage.inputTokens > 0 || usage.outputTokens > 0 || usage.cachedInputTokens > 0
  const { contextUsed, contextSize } = data.usage
  const context = contextUsed == null
    ? ''
    : ` · ${tokens(contextUsed)}${contextSize != null && contextSize > 0 ? `/${contextWindow(contextSize)} (${Math.round(contextUsed / contextSize * 100)}%)` : ''}`
  const compacting = isCompacting(data) ? data.compactingSince : null
  const thinking = !compacting && data.thinkingSince ? data.thinkingSince : null
  const stalled = data.status === 'running' && data.tail.length && !thinking && !compacting ? now - Date.parse(data.tail.at(-1)!.at) : 0
  const label = data.status === 'running' && data.activitySummary ? data.activitySummary : statusWord(data.status)
  const metrics = [
    elapsed(startedAt, now),
    counted ? `↓${tokens(usage.outputTokens)}` : '',
    context ? context.slice(3) : '',
    stalled > 120000 ? `no progress ${Math.floor(stalled / 60000)}m` : '',
  ].filter(Boolean).join(' · ')
  const labelColor = statusTextColor(data.status)
  return [Box({
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 'sm',
    children: [
      Text({
        wrap: 'truncate-end',
        maxLines: 1,
        children: [
          Text({ color: STATUS_DOT[data.status] ?? 'inactive', children: '● ' }),
          Text({ color: labelColor, dimColor: !labelColor && !data.activitySummary, children: label }),
        ],
      }),
      Text({ size: 'caption', dimColor: true, tabular: true, wrap: 'truncate-end', maxLines: 1, children: metrics }),
    ],
  })]
}

function traceNodes(ui: DesktopPaneUI, data: LiveView, now: number, fold?: DesktopFold) {
  const { Box, Text, Button, Markdown } = ui
  const nodes: ReturnType<DesktopPaneUI['Box']>[] = []
  const { opening, grouped, newest, from } = buildTraceEntries(data, undefined, TAIL, undefined, true)
  const compacting = isCompacting(data) ? data.compactingSince : null
  const thinking = !compacting && !isOver(data) && data.thinkingSince ? data.thinkingSince : null

  if (opening) {
    nodes.push(bubble(ui, fold, 'brief_0', shorten(opening, 1200), { markdown: true }))
  }

  if (data.files.length) {
    const fileLines = data.files.slice(0, 3).map(file => {
      const counts = ` (+${file.additions ?? '?'} −${file.deletions ?? '?'})`
      return Text({ size: 'caption', mono: true, dimColor: true, wrap: 'truncate-end', maxLines: 1, children: `${file.path}${counts}` })
    })
    if (data.files.length > 3) {
      fileLines.push(Text({ size: 'caption', dimColor: true, children: `+${data.files.length - 3} more files` }))
    }
    nodes.push(Box({ flexDirection: 'column', children: fileLines }))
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

  const fileItemRow = (file: NonNullable<TailRow['files']>[number], failed: boolean) => {
    const verb = FILE_VERBS[file.kind] ?? 'Edit'
    return Text({
      size: 'caption',
      mono: true,
      wrap: 'truncate-end',
      maxLines: 1,
      children: [
        Text({ weight: 'medium', dimColor: !failed, children: verb }),
        Text({ dimColor: true, children: `(${file.path})` }),
        ...(file.additions != null ? [Text({ color: 'diffAdded', children: ` +${file.additions}` }), Text({ color: 'diffRemoved', children: ` -${file.deletions ?? 0}` })] : []),
        ...(failed ? [Text({ color: 'error', children: ' · failed' })] : []),
      ],
    })
  }

  const toolItemRow = (event: TailRow, nested = false) => {
    const failed = failedTool(event)
    const out = [Text({
      size: nested ? 'caption' : 'footnote',
      mono: nested,
      dimColor: !failed,
      wrap: 'truncate-end',
      maxLines: 1,
      children: failed
        ? [Text({ children: `${toolTitle(event.text)} ` }), Text({ color: 'error', children: '· failed' })]
        : toolTitle(event.text),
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

    if (type === 'question.resolved') {
      nodes.push(bubble(ui, fold, `reply_${itemKey}`, event.answer || 'Answer delivered', { source: 'Director reply' }))
      return
    }

    if (type === 'director.notified') {
      nodes.push(bubble(ui, fold, `notify_${itemKey}`, event.text.replace(/^notify_director:\s*/, ''), { source: 'Executor notice' }))
      return
    }

    if (type === 'control.message.updated') {
      const match = /^director → (steer|queue|interrupt|message): /.exec(event.text)
      const kind = match?.[1] ?? 'message'
      const raw = match ? event.text.slice(match[0].length) : event.text
      const { sender, body } = paneSender(raw)
      const source = `${sender} ${kind}`
      nodes.push(bubble(ui, fold, `ctrl_${itemKey}`, body, { source }))
      return
    }

    if (type === 'round.ended') {
      const body = event.text.replace(/^✻\s*/, '')
      nodes.push(Text({ size: 'caption', dimColor: true, tabular: true, wrap: 'truncate-end', maxLines: 1, children: body }))
      return
    }

    if (type === 'wait.group') {
      const items = event.items!
      const active = index === grouped.length - 1 && !isOver(data)
      const checks = items.filter(item => checkTask(item) !== null).length
      const spent = elapsed(items[0]!.at, active ? now : Date.parse(items.at(-1)!.at))
      nodes.push(Text({
        size: 'footnote',
        dimColor: !active,
        tabular: true,
        wrap: 'truncate-end',
        maxLines: 1,
        children: `Waiting for background ${event.text} · ${checks} ${checks === 1 ? 'check' : 'checks'} · ${spent}${active ? '…' : ''}`,
      }))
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
      const headChildren = [
        ...labelParts,
        ...(failed ? [Text({ color: 'error', children: ' · failed' })] : []),
        ...(elapsedSuffix ? [Text({ dimColor: true, tabular: true, children: elapsedSuffix })] : []),
        ...(fold ? [Text({ dimColor: true, children: open ? ' ▾' : ' ›' })] : []),
      ]
      const head = fold
        ? Button({
            key: `codex_fold_${foldKey}`,
            plain: true,
            label,
            dimColor: !active,
            onPress: () => fold.toggle(foldKey),
            children: headChildren,
          })
        : Text({ size: 'footnote', dimColor: !active, wrap: 'truncate-end', maxLines: 1, children: headChildren })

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
        groupRows.push(Box({
          paddingLeft: 'sm',
          children: [Text({ size: 'caption', mono: true, dimColor: true, wrap: 'truncate-end', maxLines: 1, children: detail })],
        }))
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
      const streaming = index === newest && index === grouped.length - 1 && type.endsWith('.delta') && !isOver(data)
      nodes.push(Markdown({ text: clean(text) }))
      if (streaming) nodes.push(Text({ dimColor: true, children: '…' }))
      return
    }

    if (type.startsWith('tool.')) {
      nodes.push(Box({ flexDirection: 'column', children: toolItemRow(event, false) }))
      return
    }

    const color = /error|failed/.test(type) ? 'error' : type.startsWith('question') ? 'warning' : undefined
    const dimColor = type === 'source.warning' || type.startsWith('reasoning') || !color
    if (PROSE.test(type)) {
      nodes.push(Text({ color, dimColor, wrap: 'wrap', children: clean(text) }))
    } else {
      nodes.push(Text({ size: 'footnote', color, dimColor, wrap: 'truncate-end', maxLines: 1, children: clean(text) }))
    }
  })

  if (compacting) {
    nodes.push(Text({ size: 'footnote', dimColor: true, tabular: true, children: `Compacting context · ${elapsed(compacting, now)}…` }))
  } else if (thinking) {
    nodes.push(Text({ size: 'footnote', dimColor: true, tabular: true, children: `Thinking · ${elapsed(thinking, now)}…` }))
  }

  if (data.queuedPrompts?.length) {
    data.queuedPrompts.forEach((prompt, idx) => {
      const { sender, body } = paneSender(prompt.text)
      const source = prompt.mode === 'steer' ? `${sender} steer · waiting for step` : `${sender} queued`
      nodes.push(bubble(ui, fold, `queued_${prompt.seq ?? prompt.id ?? idx}`, body, { source }))
    })
  }

  if (data.pendingQuestion) {
    nodes.push(Box({
      flexDirection: 'column',
      backgroundColor: 'userMessageBackground',
      paddingX: 'sm',
      paddingY: 'xs',
      gap: 'xs',
      children: [
        Text({
          wrap: 'wrap',
          children: [
            Text({ size: 'caption', color: 'warning', weight: 'medium', children: 'Waiting for answer  ' }),
            clean(data.pendingQuestion.text),
          ],
        }),
        Text({ size: 'caption', dimColor: true, tabular: true, children: waiting(data.pendingQuestion.openedAt, data.pendingQuestion.expiresAt, now) }),
      ],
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
  const { Box, Text, Button } = ui
  return Box({
    flexDirection: 'column',
    children: threads.map(data => {
      const recordId = data.recordId ?? data.jobId
      const isFocused = recordId === focusedId
      const executor = data.executor?.label ?? 'Codex'
      const statusLabel = statusWord(data.status)
      const queued = data.queuedCount ? `${data.queuedCount} queued` : ''
      const dotColor = STATUS_DOT[data.status] ?? 'inactive'
      const stateColor = statusTextColor(data.status)
      const stateSummary = [
        executor,
        data.status !== 'queued' ? queued : '',
        data.foreign ? 'other' : '',
        data.status === 'queued' && queued ? queued : statusLabel,
      ].filter(Boolean).join(' · ')
      const accessibleLabel = `${data.label} · ${stateSummary}`

      const metaTail = [
        Text({ dimColor: true, children: executor }),
        ...(data.status !== 'queued' && queued ? [Text({ dimColor: true, children: ` · ${queued}` })] : []),
        ...(data.foreign ? [Text({ dimColor: true, children: ' · other' })] : []),
        Text({ dimColor: true, children: ' · ' }),
        Text({
          color: stateColor,
          dimColor: !stateColor,
          children: data.status === 'queued' && queued ? queued : statusLabel,
        }),
      ]

      return Box({
        flexDirection: 'row',
        alignItems: 'center',
        children: [
          Text({ color: dotColor, children: '● ' }),
          Button({
            key: `codex_tab_${recordId}`,
            plain: true,
            label: accessibleLabel,
            dimColor: !isFocused,
            onPress: () => onSelect(recordId),
            children: [
              Text({ weight: isFocused ? 'semibold' : 'regular', dimColor: !isFocused, children: data.label }),
              Text({ dimColor: true, children: ' · ' }),
              ...metaTail,
            ],
          }),
        ],
      })
    }),
  })
}

function desktopComposer(
  ui: Pick<DesktopPaneUI, 'Text'>,
  composer: DesktopComposer,
  active: boolean,
) {
  const errorNotice = !composer.sending && composer.notice?.error ? composer.notice.text : null
  const placeholder = composer.sending
    ? `Sending (${composer.sending})…`
    : active
      ? 'Steer this task…'
      : 'Start a new round in this thread…'
  return [
    composer.Input({
      key: composer.key,
      value: composer.value,
      placeholder,
      submitLabel: '↑',
      rows: 1,
      onInput: composer.onInput,
      onSubmit: composer.onSubmit,
    }),
    ...(errorNotice ? [ui.Text({ size: 'caption', color: 'error', wrap: 'wrap', children: errorNotice })] : []),
  ]
}

export function desktopPaneBody(ui: DesktopPaneUI, model: DesktopPaneModel) {
  const { Box, Text } = ui
  const trimmedBackground = model.background?.trim()
  const backgroundColor = trimmedBackground && trimmedBackground !== 'transparent' ? trimmedBackground : undefined

  if (!model.threads.length) {
    return Box({
      flexDirection: 'column',
      ...(backgroundColor ? { backgroundColor } : {}),
      paddingX: 'sm',
      paddingY: 'xs',
      children: [Text({ color: 'subtle', children: 'No tasks dispatched from this session yet.' })],
    })
  }

  const focused = model.threads.find(data => (data.recordId ?? data.jobId) === model.selected) ?? model.threads[0]!
  const focusedId = focused.recordId ?? focused.jobId
  const trimmed: LiveView = {
    ...focused,
    activeCommands: [],
    lastMessage: focused.lastMessage ? { ...focused.lastMessage, text: shorten(focused.lastMessage.text, 40000) } : null,
    tail: focused.tail.map(event => ({ ...event, text: shorten(event.text, 40000) })),
  }

  const active = hasActiveRound(focused)
  const trace = traceNodes(ui, trimmed, model.now, model.fold)
  const plan = planBlock(ui, trimmed)
  const status = statusRow(ui, trimmed, model.now)
  const list = taskList(ui, model.threads, focusedId, model.onSelect)
  const composerBlock = model.composer ? desktopComposer(ui, model.composer, active) : []

  return Box({
    flexDirection: 'column',
    ...(backgroundColor ? { backgroundColor } : {}),
    paddingX: 'sm',
    paddingY: 'xs',
    gap: 'sm',
    children: [
      Box({ flexDirection: 'column', flexGrow: 1, gap: 'xs', children: [...trace, ...plan] }),
      Box({ flexDirection: 'column', flexShrink: 0, gap: 'xs', children: [...status, list, ...composerBlock] }),
    ],
  })
}
