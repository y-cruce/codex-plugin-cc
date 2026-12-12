import type { Elements, RenderElement } from 'claude-code'
import { DEFAULT_TAG, formatDebugCheck, noteTopic, proseMarkdown } from './prompt.ts'
import type { DebugCheck, ExplanationCard, NoteTag } from './prompt.ts'

export type StoredView =
  | { kind: 'offer'; line: string; explanation?: string; shownAt: number; promptsSurvived?: number }
  | { kind: 'explaining'; line: string; iteration: number }
  | { kind: 'explained'; line: string; text: string; iteration: number; shownAt: number; promptsSurvived?: number }
  | { kind: 'asked'; line: string; iteration?: number; shownAt: number }
  | { kind: 'failed'; reason: 'explain' }

export type AbovePromptUI = Pick<Elements['desktop'], 'Box' | 'Text' | 'Button' | 'Markdown' | 'Code'>

export type OfferHandlers = {
  onLearnMore: () => void
  onKnown: () => void
  onToggleAbout?: () => void
  onDismiss: () => void
}

export type ExplainedHandlers = {
  onUnderstood: () => void
  onChat: () => void
  onDismiss: () => void
}

export type AskedHandlers = {
  onHelpful: () => void
  onNotRelevant?: () => void
  onNotUnderstood: () => void
  onDismiss: () => void
}

type CopySpan = { text: string; bold?: boolean }
const ABOUT_SPANS: ReadonlyArray<ReadonlyArray<CopySpan>> = [
  [{ text: '侧边代理会在 Claude 工作时为你把关。' }],
  [{ text: '遇到你可能漏掉的重要事项时，本插件会在输入框上方提醒你。' }],
  [{ text: '点击' }, { text: '了解更多', bold: true }, { text: '可查看详细解释，并在主对话中继续讨论。' }],
]

const CHOICE_GAP = 3
const ABOUT_CARD_WIDTH = 60

function renderSpans(ui: AbovePromptUI, segments: ReadonlyArray<ReadonlyArray<CopySpan>>, dim: boolean): RenderElement[] {
  const { Text } = ui
  const flat = segments.flatMap((seg, idx) => (idx === 0 ? seg : [{ text: ' ' }, ...seg]))
  return flat.map((span) => Text({
    ...(span.bold ? { bold: true } : dim ? { dimColor: true } : {}),
    children: span.text,
  }))
}

function renderAboutCard(ui: AbovePromptUI): RenderElement {
  const { Box, Text } = ui
  return Box({
    position: 'absolute',
    bottom: 1,
    left: 0,
    display: 'none',
    hover: { display: 'flex' },
    flexDirection: 'column',
    borderStyle: 'round',
    borderDimColor: true,
    paddingX: 1,
    width: ABOUT_CARD_WIDTH,
    children: [
      Text({
        wrap: 'wrap',
        children: renderSpans(ui, ABOUT_SPANS, false),
      }),
    ],
  })
}

function renderLead(ui: AbovePromptUI, tag: NoteTag, surface: string): RenderElement {
  const { Text } = ui
  return Text({
    ...(surface === 'desktop' ? { color: 'subtle' } : { dimColor: true }),
    children: `${tag} \u00B7 `,
  })
}

type ChoiceSpec = {
  key: string
  hotkey: string
  label: string
  onPress: () => void
  dim?: boolean
  role?: 'dismiss'
}

function renderChoice(ui: AbovePromptUI, spec: ChoiceSpec): RenderElement {
  const { Box, Button } = ui
  return Box({
    marginRight: CHOICE_GAP,
    children: [
      Button({
        key: spec.key,
        hotkey: spec.hotkey,
        label: spec.label,
        ...(spec.dim ? { dimColor: true } : {}),
        ...(spec.role ? { role: spec.role } : {}),
        onPress: spec.onPress,
      }),
    ],
  })
}

function renderChoicesRow(ui: AbovePromptUI, specs: readonly ChoiceSpec[]): RenderElement {
  const { Box } = ui
  return Box({
    flexWrap: 'wrap',
    children: specs.map((spec) => renderChoice(ui, spec)),
  })
}

function renderProse(ui: AbovePromptUI, body: string, title: string): RenderElement | null {
  const md = proseMarkdown(body, title)
  if (md === '') return null
  return ui.Markdown({ text: md })
}

export function renderOffer(
  ui: AbovePromptUI,
  opts: {
    tag: NoteTag
    line: string
    surface: string
    showAbout: boolean
    isAboutOpen: boolean
    handlers: OfferHandlers
  },
): RenderElement {
  const { Box, Text } = ui
  const { tag, line, surface, showAbout, isAboutOpen, handlers } = opts

  let head: RenderElement
  if (isAboutOpen && showAbout) {
    head = Text({
      wrap: 'wrap',
      children: renderSpans(ui, ABOUT_SPANS, true),
    })
  } else if (surface === 'desktop') {
    const lead = renderLead(ui, tag, surface)
    head = Box({
      flexDirection: 'row',
      alignItems: 'flex-start',
      children: [
        Box({
          key: 'heads_up_about',
          flexShrink: 0,
          children: showAbout ? [lead, renderAboutCard(ui)] : [lead],
        }),
        Text({ wrap: 'wrap', children: line }),
      ],
    })
  } else {
    head = Text({
      wrap: 'wrap',
      children: [renderLead(ui, tag, surface), line],
    })
  }

  const choices: ChoiceSpec[] = [
    { key: 'heads_up_learn_more', hotkey: '1', label: '了解更多', onPress: handlers.onLearnMore },
    { key: 'heads_up_known', hotkey: '2', label: '已经知道', onPress: handlers.onKnown },
  ]
  if (showAbout && handlers.onToggleAbout) {
    choices.push({
      key: 'heads_up_about_toggle',
      hotkey: '3',
      label: isAboutOpen ? '返回主题' : '这是什么',
      onPress: handlers.onToggleAbout,
      dim: true,
    })
  }
  choices.push({
    key: 'heads_up_dismiss',
    hotkey: '0',
    label: '关闭',
    onPress: handlers.onDismiss,
    role: 'dismiss',
  })

  return Box({
    flexDirection: 'column',
    marginTop: 1,
    children: [head, renderChoicesRow(ui, choices)],
  })
}

export function renderExplaining(ui: AbovePromptUI): RenderElement {
  const { Box, Text } = ui
  return Box({
    marginTop: 1,
    children: [
      Text({ wrap: 'truncate-end', dimColor: true, children: '稍等\u2026' }),
    ],
  })
}

export function renderExplained(
  ui: AbovePromptUI,
  opts: {
    tag: NoteTag
    line: string
    cards: readonly ExplanationCard[]
    surface: string
    handlers: ExplainedHandlers | null
  },
): RenderElement {
  const { Box, Code, Text } = ui
  const { tag, line, cards, surface, handlers } = opts

  const cardNodes = cards.map((card) => {
    const parts: RenderElement[] = []
    const leadNode = renderProse(ui, card.lead, card.title)
    if (leadNode) parts.push(leadNode)
    if (card.sketch.length > 0) {
      parts.push(Code({
        source: card.sketch.map((row) => (row === '' ? ' ' : row)).join('\n'),
        language: 'text',
        wrap: 'truncate-end',
      }))
    }
    const captionNode = renderProse(ui, card.caption, '')
    if (captionNode) parts.push(captionNode)
    return Box({
      flexDirection: 'column',
      marginBottom: 1,
      children: parts,
    })
  })

  const children: RenderElement[] = [
    Box({
      flexDirection: 'column',
      marginBottom: 1,
      children: [
        Text({
          wrap: 'wrap',
          children: [renderLead(ui, tag ?? DEFAULT_TAG, surface), noteTopic(line)],
        }),
      ],
    }),
    ...cardNodes,
  ]

  if (handlers !== null) {
    children.push(renderChoicesRow(ui, [
      { key: 'heads_up_understood', hotkey: '1', label: '明白了', onPress: handlers.onUnderstood },
      { key: 'heads_up_chat', hotkey: '2', label: '在主对话继续聊', onPress: handlers.onChat },
      { key: 'heads_up_dismiss', hotkey: '0', label: '关闭', onPress: handlers.onDismiss, role: 'dismiss' },
    ]))
  }

  return Box({
    flexDirection: 'column',
    marginTop: 1,
    children,
  })
}

export function renderAsked(
  ui: AbovePromptUI,
  opts: {
    isExplained: boolean
    handlers: AskedHandlers
  },
): RenderElement {
  const { Box, Text } = ui
  const { isExplained, handlers } = opts

  const hasNotRelevant = !isExplained && Boolean(handlers.onNotRelevant)
  const choices: ChoiceSpec[] = [
    { key: 'heads_up_helpful', hotkey: '1', label: '有帮助', onPress: handlers.onHelpful },
  ]
  if (hasNotRelevant && handlers.onNotRelevant) {
    choices.push({ key: 'heads_up_not_relevant', hotkey: '2', label: '不相关', onPress: handlers.onNotRelevant })
  }
  choices.push({
    key: 'heads_up_not_understood',
    hotkey: hasNotRelevant ? '3' : '2',
    label: '没看懂',
    onPress: handlers.onNotUnderstood,
  })
  choices.push({ key: 'heads_up_dismiss', hotkey: '0', label: '关闭', onPress: handlers.onDismiss, role: 'dismiss' })

  return Box({
    marginTop: 1,
    flexWrap: 'wrap',
    children: [
      Box({
        marginRight: CHOICE_GAP,
        children: [Text({ dimColor: true, wrap: 'truncate-end', children: '已关闭。' })],
      }),
      ...choices.map((spec) => renderChoice(ui, spec)),
    ],
  })
}

export function renderFailed(ui: AbovePromptUI, onDismiss: () => void): RenderElement {
  const { Box, Text } = ui
  return Box({
    marginTop: 1,
    children: [
      Text({
        wrap: 'truncate-end',
        children: [
          '没能生成解释 ',
          Text({ dimColor: true, children: '\u00B7' }),
          ' ',
        ],
      }),
      renderChoice(ui, {
        key: 'heads_up_failed_ok',
        hotkey: '0',
        label: '好的',
        onPress: onDismiss,
        role: 'dismiss',
      }),
    ],
  })
}

export function renderWithDebug(
  ui: AbovePromptUI,
  checks: readonly DebugCheck[],
  body: RenderElement | null,
): RenderElement {
  const { Box, Text } = ui
  const debugBlock = Box({
    flexDirection: 'column',
    marginTop: 1,
    children: checks.map((check) => Text({
      wrap: 'truncate-end',
      dimColor: true,
      children: formatDebugCheck(check),
    })),
  })
  return Box({
    flexDirection: 'column',
    children: body ? [debugBlock, body] : [debugBlock],
  })
}
