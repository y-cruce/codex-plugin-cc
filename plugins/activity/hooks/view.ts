import type { Color, Elements } from 'claude-code'
import type {
  ActiveComposer,
  ActivityState,
  AskItem,
  FailedTurnItem,
  FilterTab,
  ReviewItem,
  SessionWaiting,
  SurfaceKind,
  TurnSummary,
} from '../types/index.d.ts'
import {
  buildMultiAnswerText,
  formatCoarseTimeAgo,
  isEntryClearable,
  isEntryNews,
  normalizeQuestionText,
  orderAskOptions,
} from './model.ts'
import type { ActivityEntry, DerivedInbox, EntryKind } from './model.ts'

export type ActivityUI = Pick<Elements['desktop'], 'Box' | 'Text' | 'Button' | 'Input'> & {
  Svg?: Elements['desktop']['Svg']
}

export type ActivityViewActions = {
  onSelectFilter: (filter: FilterTab) => void
  onMarkAllRead: () => void
  onClearRead: () => void
  onApplyPending: () => void
  /** Opens an entry's detail page in the same pane (Orca list → detail). */
  onOpenEntry: (entryKey: string) => void
  onBackToList: () => void
  onStepDetail: (delta: -1 | 1) => void
  onAnswerAskOption: (itemId: string, boundAskId: string, label: string) => void
  onToggleMulti: (itemId: string, askId: string, label: string) => void
  onSubmitMulti: (itemId: string, boundAskId: string) => void
  onOpenComposer: (entryKey: string, draftKey: string, initialValue: string, askId?: string) => void
  onSubmitComposer: (entryKey: string, value: string) => void
  onCancelComposer: () => void
  onSubmitAskDraft: (itemId: string, boundAskId: string) => void
  onClearDraft: (draftKey: string) => void
  onRefreshStaleAsk: (itemId: string) => void
  onRetry: (itemId: string) => void
  onAckReview: (itemId: string) => void
  onSubmitReviewOverride: (itemId: string) => void
  onMarkRead: (entryKey: string) => void
  onMarkUnread: (entryKey: string) => void
  onClearEntry: (entryKey: string) => void
  onOpenSession: (sessionId: string) => void
}

const ROW_HOVER_BG = '#80808016'
const ROW_SELECTED_BG = '#80808024'
const ROW_SELECTED_HOVER_BG = '#8080802a'
const OPTION_GROUP_BG = '#8080800f'
const OPTION_RECOMMENDED_BG = '#80808018'
const OPTION_RECOMMENDED_HOVER_BG = '#80808026'
const SUBTLE_BG = '#80808014'

// Below 54 character cells (~400px in Desktop), tighten filter labels and collapse secondary actions to icons.
export const NARROW_COLUMNS_THRESHOLD = 54
// Fixed single-line slot width (in character cells) shared by the right-hand time and hover action icons.
export const TIME_SLOT_WIDTH = 7
/** Reserved width, right of the time, for the hover icons: never shared with the time. */
export const ACTION_SLOT_WIDTH = 5

// Neutral mid-gray stroke works cleanly on both dark and light Desktop themes (Svg draws as image, so avoid currentColor).
const ICON_STROKE = '#8e939c'
const ICON_STROKE_DIM = '#6b7078'

const svgWrap = (inner: string, stroke = ICON_STROKE, strokeWidth = 1.9) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="${stroke}" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round">${inner}</svg>`

const SVG_DESKTOP = svgWrap(
  '<rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/>',
)
const SVG_CLI = svgWrap(
  '<rect x="2" y="4" width="20" height="16" rx="2"/><polyline points="7 9 11 12 7 15"/><line x1="13" y1="15" x2="17" y2="15"/>',
)
const SVG_CHECK_CHECK = (stroke = ICON_STROKE) =>
  svgWrap('<path d="M18 6 7 17l-5-5"/><path d="m22 10-7.5 7.5L13 16"/>', stroke, 2.1)
const SVG_CHECK = svgWrap('<path d="M20 6 9 17l-5-5"/>', ICON_STROKE, 2.2)
const SVG_MARK_UNREAD = svgWrap(
  '<circle cx="12" cy="12" r="7"/><circle cx="12" cy="12" r="2.5" fill="#8e939c"/>',
  ICON_STROKE,
  1.8,
)
const SVG_ARROW_LEFT = svgWrap('<path d="m12 19-7-7 7-7"/><path d="M19 12H5"/>', ICON_STROKE, 2)
const SVG_CHEVRON_UP = (stroke: string) => svgWrap('<path d="m18 15-6-6-6 6"/>', stroke, 2.2)
const SVG_CHEVRON_DOWN = (stroke: string) => svgWrap('<path d="m6 9 6 6 6-6"/>', stroke, 2.2)
const SVG_CLEAR = svgWrap('<path d="M18 6 6 18"/><path d="m6 6 12 12"/>', ICON_STROKE, 2.2)

// Row line-3 kind icons (matching Orca `ActivityInboxRow.tsx:256` & `activity-inbox-entries.tsx:300`)
const SVG_KIND_ASK = svgWrap(
  '<circle cx="12" cy="12" r="10"/><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"/><line x1="12" y1="17" x2="12.01" y2="17"/>',
  ICON_STROKE,
  2,
)
const SVG_KIND_WAITING = svgWrap(
  '<circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>',
  ICON_STROKE,
  2,
)
const SVG_KIND_REVIEW = svgWrap(
  '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/>',
  ICON_STROKE,
  2,
)
const SVG_KIND_TURN = svgWrap(
  '<path d="M5 4h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H9l-6 4V6a2 2 0 0 1 2-2Z"/><path d="M7 9h10M7 13h6"/>',
  ICON_STROKE,
  2,
)
const SVG_KIND_FAILED = svgWrap(
  '<circle cx="12" cy="12" r="10"/><path d="m15 9-6 6"/><path d="m9 9 6 6"/>',
  ICON_STROKE,
  2,
)

function keycapSvg(n: number): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20"><rect x="1" y="1" width="18" height="18" rx="4" fill="#80808024" stroke="#80808055" stroke-width="1"/><text x="10" y="14" text-anchor="middle" font-family="system-ui,-apple-system,sans-serif" font-size="11" font-weight="600" fill="#9ea4ae">${n}</text></svg>`
}

function keycap(ui: ActivityUI, n: number) {
  if (ui.Svg) {
    return ui.Svg({ source: keycapSvg(n), alt: String(n), width: 18, height: 18 })
  }
  return ui.Text({ size: 'caption', dimColor: true, tabular: true, children: `[${n}]` })
}

function sourceIcon(ui: ActivityUI, surface: SurfaceKind) {
  const alt = surface === 'desktop' ? 'Desktop 会话' : 'CLI 会话'
  if (ui.Svg) {
    return ui.Svg({
      source: surface === 'desktop' ? SVG_DESKTOP : SVG_CLI,
      alt,
      width: 14,
      height: 14,
    })
  }
  return ui.Text({ size: 'caption', dimColor: true, children: surface === 'desktop' ? '▣' : '>_' })
}

function kindIcon(ui: ActivityUI, kind: EntryKind) {
  switch (kind) {
    case 'ask':
      return iconOrGlyph(ui, SVG_KIND_ASK, '需要回复', '?', 12)
    case 'waiting':
      return iconOrGlyph(ui, SVG_KIND_WAITING, '等待中', '◷', 12)
    case 'review':
      return iconOrGlyph(ui, SVG_KIND_REVIEW, '待过目', '◉', 12)
    case 'turn':
      return iconOrGlyph(ui, SVG_KIND_TURN, '对话', '◌', 12)
    case 'turn_failed':
      return iconOrGlyph(ui, SVG_KIND_FAILED, '失败', '×', 12)
  }
}

function iconOrGlyph(ui: ActivityUI, source: string, alt: string, fallbackGlyph: string, size = 14) {
  if (ui.Svg) {
    return ui.Svg({ source, alt, width: size, height: size })
  }
  return ui.Text({ size: 'caption', dimColor: true, children: fallbackGlyph })
}

/**
 * Plain Button wrapping a Box renders full-width with 0px horizontal padding in Desktop
 * so text edges align cleanly with surrounding content.
 */
function alignedButton(
  ui: ActivityUI,
  key: string,
  label: string,
  onPress: () => void,
  content: ReturnType<ActivityUI['Box']> | ReturnType<ActivityUI['Text']>,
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

function draftBlock(
  ui: ActivityUI,
  draftKey: string,
  text: string,
  sendLabel: string,
  onSend: () => void,
  onEdit: () => void,
  onClear: () => void,
) {
  const { Box, Text, Button } = ui
  return Box({
    flexDirection: 'column',
    backgroundColor: SUBTLE_BG,
    paddingX: 'sm',
    paddingY: 'xs',
    gap: 'xs',
    children: [
      Text({ size: 'footnote', wrap: 'wrap', children: `草稿：${text}` }),
      Box({
        flexDirection: 'row',
        flexWrap: 'wrap',
        gap: 'xs',
        children: [
          Button({ key: `act_draft_send_${draftKey}`, label: sendLabel + ' ↵', variant: 'primary', onPress: onSend }),
          Button({ key: `act_draft_edit_${draftKey}`, label: '重写', onPress: onEdit }),
          Button({ key: `act_draft_clear_${draftKey}`, label: '清空', dimColor: true, onPress: onClear }),
        ],
      }),
    ],
  })
}

/** Free-text reply with no choices: 「回复…」 opens the inline Input; Enter makes a draft; 「发送」 sends it. */
function freeTextReply(
  ui: ActivityUI,
  entry: ActivityEntry,
  draftKey: string,
  draftText: string | undefined,
  askId: string | undefined,
  activeComposer: ActiveComposer | null,
  actions: ActivityViewActions,
  onSend: () => void,
): ViewNode[] {
  const { Box, Button } = ui
  if (activeComposer) return [inlineComposerBlock(ui, activeComposer, '输入你的回复内容，按回车生成草稿…', actions)]
  if (draftText) {
    return [
      draftBlock(
        ui,
        draftKey,
        draftText,
        '发送',
        onSend,
        () => actions.onOpenComposer(entry.key, draftKey, draftText, askId),
        () => actions.onClearDraft(draftKey),
      ),
    ]
  }
  return [
    Box({
      flexDirection: 'row',
      children: [
        Button({
          key: `act_free_reply_${entry.key}`,
          label: '回复…',
          variant: 'primary',
          onPress: () => actions.onOpenComposer(entry.key, draftKey, '', askId),
        }),
      ],
    }),
  ]
}

function inlineComposerBlock(
  ui: ActivityUI,
  composer: ActiveComposer,
  placeholder: string,
  actions: ActivityViewActions,
) {
  const { Box, Button, Input } = ui
  return Box({
    flexDirection: 'column',
    backgroundColor: SUBTLE_BG,
    paddingX: 'sm',
    paddingY: 'xs',
    gap: 'xs',
    children: [
      Input({
        key: `act_input_${composer.entryKey}_${composer.rev}`,
        rows: 2,
        placeholder,
        ...(composer.initialValue ? { value: composer.initialValue } : {}),
        submitLabel: '生成草稿',
        autoFocus: true,
        onSubmit: value => actions.onSubmitComposer(composer.entryKey, value),
      }),
      Box({
        flexDirection: 'row',
        justifyContent: 'flex-end',
        children: [
          Button({
            key: `act_input_cancel_${composer.entryKey}`,
            label: '取消',
            dimColor: true,
            onPress: actions.onCancelComposer,
          }),
        ],
      }),
    ],
  })
}

type NumberedChoiceRow = {
  key: string
  label: string
  detail?: string
  recommended?: boolean
  checked?: boolean
  multi?: boolean
  dimLabel?: boolean
  onPress: () => void
}

/**
 * Orca parity (`BotItemQuickReplyRows.tsx:28-33,190-295` + `popover.png`):
 * ONE single rounded group Box holding every numbered choice row + "其他…" as the final numbered row.
 * Individual rows are borderless inside the group, highlighted on hover.
 */
function renderNumberedOptionsGroup(
  ui: ActivityUI,
  groupKey: string,
  choices: readonly NumberedChoiceRow[],
) {
  const { Box, Text } = ui
  const rows = choices.map((choice, idx) => {
    const num = idx + 1
    const lifted = Boolean(choice.recommended || choice.checked)
    const checkPrefix = choice.multi ? (choice.checked ? '[✓] ' : '[ ] ') : ''
    const rowContent = Box({
      flexDirection: 'row',
      alignItems: 'flex-start',
      gap: 'xs',
      paddingX: 'xs',
      paddingY: 'xs',
      children: [
        Box({
          flexShrink: 0,
          children: [keycap(ui, num)],
        }),
        Box({
          flexDirection: 'column',
          flexGrow: 1,
          children: [
            Box({
              flexDirection: 'row',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: 'xs',
              children: [
                Box({
                  flexGrow: 1,
                  children: [
                    Text({
                      size: 'footnote',
                      weight: choice.recommended || choice.checked ? 'medium' : 'regular',
                      dimColor: choice.dimLabel,
                      wrap: 'wrap',
                      children: `${checkPrefix}${choice.label}`,
                    }),
                  ],
                }),
                ...(choice.recommended
                  ? [Text({ size: 'caption', dimColor: true, children: '★ 推荐' })]
                  : []),
              ],
            }),
            ...(choice.detail
              ? [Text({ size: 'caption', dimColor: true, wrap: 'wrap', children: choice.detail })]
              : []),
          ],
        }),
      ],
    })

    return Box({
      key: `act_grp_row_${groupKey}_${choice.key}`,
      flexDirection: 'column',
      ...(lifted ? { backgroundColor: OPTION_RECOMMENDED_BG } : {}),
      hover: { backgroundColor: lifted ? OPTION_RECOMMENDED_HOVER_BG : ROW_HOVER_BG },
      children: [
        alignedButton(
          ui,
          `act_grp_btn_${groupKey}_${choice.key}`,
          `${num} ${choice.label}`,
          choice.onPress,
          rowContent,
          choice.dimLabel,
        ),
      ],
    })
  })

  return Box({
    flexDirection: 'column',
    borderStyle: 'round',
    borderColor: 'promptBorder',
    borderDimColor: true,
    backgroundColor: OPTION_GROUP_BG,
    paddingX: 'xs',
    paddingY: 'xs',
    children: rows,
  })
}

function askDetail(
  ui: ActivityUI,
  state: ActivityState,
  entry: ActivityEntry,
  item: AskItem,
  actions: ActivityViewActions,
) {
  const { Box, Text, Button } = ui
  const view = item
  const orderedOptions = orderAskOptions(view.options)
  const draftKey = `ask:${item.itemId}`
  const draft = state.drafts[draftKey]
  const activeComposer =
    state.composer && state.composer.entryKey === entry.key && state.openedKey === entry.key
      ? state.composer
      : null
  const multiEntry = state.multiChecks[item.itemId]
  const selectedLabels = multiEntry && multiEntry.askId === view.askId ? multiEntry.selected : []
  const isMulti = Boolean(view.multiSelect)

  // Receipt / stale status lives solely on Line 3; expanded area keeps ONLY the needed action.
  if (item.staleNotice) {
    return [
      Box({
        flexDirection: 'row',
        alignItems: 'center',
        gap: 'xs',
        children: [
          Button({
            key: `act_refresh_${item.itemId}`,
            label: '刷新到新版',
            variant: 'primary',
            onPress: () => actions.onRefreshStaleAsk(item.itemId),
          }),
        ],
      }),
    ]
  }

  if (item.reply) {
    if (item.reply.deliveryStatus === 'pending_retry') {
      return [
        Box({
          flexDirection: 'row',
          alignItems: 'center',
          gap: 'xs',
          children: [
            Button({
              key: `act_retry_${item.itemId}`,
              label: '重试',
              onPress: () => actions.onRetry(item.itemId),
            }),
          ],
        }),
      ]
    }
    return []
  }

  const children: ReturnType<ActivityUI['Box'] | ActivityUI['Text'] | ActivityUI['Button']>[] = [
    Text({ size: 'footnote', dimColor: true, wrap: 'wrap', children: view.context }),
  ]

  if (draft?.askId && draft.askId !== view.askId) children.push(Text({ size: 'caption', color: 'warning', children: '草稿属于旧问题，请重写后再发。' }))

  // Quiet single-line superseded reply note on refreshed v2 (only shown here, never duplicated in Line 3)
  if (item.supersededReplies && item.supersededReplies.length > 0) {
    for (const old of item.supersededReplies) {
      children.push(
        Text({
          size: 'caption',
          dimColor: true,
          wrap: 'wrap',
          children: `#${item.number} · 旧版回复「${old.answer}」：问题已更新，未送达`,
        }),
      )
    }
  }

  if (normalizeQuestionText(view.question) !== normalizeQuestionText(entry.title)) {
    children.push(Text({ weight: 'semibold', wrap: 'wrap', children: view.question }))
  }

  // No options: fixed choices would be artificial, so the reply is free text only.
  if (orderedOptions.length === 0) {
    children.push(...freeTextReply(ui, entry, draftKey, draft?.text, view.askId, activeComposer, actions, () =>
      actions.onSubmitAskDraft(item.itemId, draft?.askId ?? view.askId),
    ))
    return children
  }

  // Single rounded option group Box with numbered options + "其他…" as the last numbered row
  const groupChoices: NumberedChoiceRow[] = orderedOptions.map((option, idx) => ({
    key: `opt_${idx}`,
    label: option.label,
    detail: option.detail,
    recommended: option.recommended,
    multi: isMulti,
    checked: isMulti && selectedLabels.includes(option.label),
    onPress: () => {
      if (isMulti) {
        actions.onToggleMulti(item.itemId, view.askId, option.label)
      } else {
        return actions.onAnswerAskOption(item.itemId, view.askId, option.label)
      }
    },
  }))
  groupChoices.push({
    key: 'other',
    label: '其他…',
    dimLabel: true,
    onPress: () => actions.onOpenComposer(entry.key, draftKey, draft?.text ?? '', view.askId),
  })

  children.push(renderNumberedOptionsGroup(ui, `${item.itemId}_${view.askId}`, groupChoices))

  if (activeComposer) {
    children.push(
      inlineComposerBlock(ui, activeComposer, '输入你的回复内容，按回车生成草稿…', actions),
    )
  } else if (draft) {
    children.push(
      draftBlock(
        ui,
        draftKey,
        draft.text,
        isMulti ? '合并发送' : '发送',
        () => {
          if (isMulti) {
            return actions.onSubmitMulti(item.itemId, draft.askId ?? view.askId)
          } else {
            return actions.onSubmitAskDraft(item.itemId, draft.askId ?? view.askId)
          }
        },
        () => actions.onOpenComposer(entry.key, draftKey, draft.text, view.askId),
        () => actions.onClearDraft(draftKey),
      ),
    )
  }

  if (isMulti && !activeComposer) {
    const previewMulti = buildMultiAnswerText(view.options, selectedLabels, draft?.text)
    if (previewMulti && !draft) {
      children.push(
        Box({
          flexDirection: 'row',
          children: [
            Button({
              key: `act_multi_send_${item.itemId}_${view.askId}`,
              label: `发送所选 (${selectedLabels.length})`,
              variant: 'primary',
              onPress: () => actions.onSubmitMulti(item.itemId, view.askId),
            }),
          ],
        }),
      )
    }
  }

  return children
}

function waitingDetail(ui: ActivityUI, waiting: SessionWaiting) {
  const { Text } = ui
  return [
    Text({ size: 'footnote', dimColor: true, wrap: 'wrap', children: waiting.detail }),
  ]
}

function reviewDetail(
  ui: ActivityUI,
  state: ActivityState,
  entry: ActivityEntry,
  review: ReviewItem,
  actions: ActivityViewActions,
) {
  const { Box, Text, Button } = ui
  const draftKey = `review:${review.itemId}`
  const draft = state.drafts[draftKey]
  const activeComposer =
    state.composer && state.composer.entryKey === entry.key && state.openedKey === entry.key
      ? state.composer
      : null

  if (review.overrideReply) {
    return review.overrideReply.deliveryStatus === 'pending_retry'
      ? [Button({key: 'retry_' + review.itemId, label: '重试', onPress: () => actions.onRetry(review.itemId)})] : []
  }

  const children: ReturnType<ActivityUI['Box'] | ActivityUI['Text'] | ActivityUI['Button']>[] = [
    Text({ size: 'footnote', wrap: 'wrap', children: review.decision }),
    Text({ size: 'footnote', dimColor: true, wrap: 'wrap', children: `理由：${review.reason}` }),
    Text({ size: 'footnote', dimColor: true, wrap: 'wrap', children: `影响：${review.impact}` }),
  ]

  if (activeComposer) {
    children.push(
      inlineComposerBlock(ui, activeComposer, '输入想改成的方案，按回车生成草稿…', actions),
    )
  } else if (draft) {
    children.push(
      draftBlock(
        ui,
        draftKey,
        draft.text,
        '发送',
        () => actions.onSubmitReviewOverride(review.itemId),
        () => actions.onOpenComposer(entry.key, draftKey, draft.text, review.revision),
        () => actions.onClearDraft(draftKey),
      ),
    )
  }

  children.push(
    Box({
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: 'xs',
      children: [
        Button({
          key: `act_rev_ack_${review.itemId}`,
          label: '已过目',
          variant: 'primary',
          onPress: () => actions.onAckReview(review.itemId),
        }),
        ...(!draft && !activeComposer
          ? [
              Button({
                key: `act_rev_edit_${review.itemId}`,
                label: '改成…',
                onPress: () => actions.onOpenComposer(entry.key, draftKey, '', review.revision),
              }),
            ]
          : []),
      ],
    }),
  )

  return children
}

function turnDetail(
  ui: ActivityUI,
  entry: ActivityEntry,
  turns: TurnSummary[],
  now: number,
) {
  const { Box, Text } = ui
  const olderCount = Math.max(0, entry.session.turnsTotal - turns.length)
  const children: ReturnType<ActivityUI['Box'] | ActivityUI['Text']>[] = []

  for (const turn of turns) {
    children.push(
      Box({
        flexDirection: 'column',
        children: [
          Box({
            flexDirection: 'row',
            justifyContent: 'space-between',
            gap: 'xs',
            children: [
              Box({
                flexGrow: 1, flexShrink: 1, minWidth: 0,
                children: [Text({ size: 'footnote', weight: 'semibold', wrap: 'wrap', children: turn.title })],
              }),
              Box({ flexShrink: 0, children: [Text({ size: 'caption', dimColor: true, tabular: true, children: formatCoarseTimeAgo(turn.at, now) })] }),
            ],
          }),
          Text({ size: 'caption', dimColor: true, wrap: 'wrap', children: turn.summary }),
        ],
      }),
    )
  }

  if (olderCount > 0) {
    children.push(
      Text({
        size: 'caption',
        color: 'subtle',
        wrap: 'wrap',
        children: `更早 ${olderCount} 轮只计数、未保留摘要`,
      }),
    )
  }

  return children
}

function failedTurnDetail(ui: ActivityUI, item: FailedTurnItem) {
  const { Text } = ui
  return [
    Text({ size: 'footnote', dimColor: true, wrap: 'wrap', children: item.summary }),
    Text({ size: 'caption', mono: true, dimColor: true, wrap: 'wrap', children: item.detail }),
  ]
}

/**
 * Orca parity (`ActivityInboxRow.tsx:280-290`, `ActivityInboxRowControls.tsx:54-75`):
 * Hover action icons positioned absolutely at top-right of the keyed row Box with
 * `display: 'none'` + `hover: { display: 'flex' }` for zero reflow. Uses `plain: true`
 * ghost icons inside a reserved slot right of the time (ACTION_SLOT_WIDTH), so they never cover it.
 * Never rendered on active to-dos.
 */
function renderRowHoverActions(
  ui: ActivityUI,
  entry: ActivityEntry,
  actions: ActivityViewActions,
) {
  if (!isEntryNews(entry)) return null
  const { Box, Button } = ui
  const isUnread = !entry.read
  const toggleLabel = isUnread ? '标为已读' : '标为未读'
  const buttons: ReturnType<ActivityUI['Button']>[] = [
    Button({
      key: `act_hover_read_${entry.key}`,
      plain: true,
      label: toggleLabel,
      onPress: () => {
        if (isUnread) actions.onMarkRead(entry.key)
        else actions.onMarkUnread(entry.key)
      },
      children: [
        iconOrGlyph(ui, isUnread ? SVG_CHECK : SVG_MARK_UNREAD, toggleLabel, isUnread ? '✓' : '○', 14),
      ],
    }),
  ]
  if (isEntryClearable(entry)) {
    buttons.push(
      Button({
        key: `act_hover_clear_${entry.key}`,
        plain: true,
        label: '清除',
        onPress: () => actions.onClearEntry(entry.key),
        children: [iconOrGlyph(ui, SVG_CLEAR, '清除', '×', 14)],
      }),
    )
  }

  return Box({
    position: 'absolute',
    top: 0.3,
    right: 0,
    display: 'none',
    hover: { display: 'flex' },
    flexDirection: 'row',
    justifyContent: 'flex-end',
    alignItems: 'center',
    gap: 'xs',
    children: buttons,
  })
}

type ViewNode = ReturnType<ActivityUI['Box'] | ActivityUI['Text'] | ActivityUI['Button']>

/** The entry's activity / answer area: the same reply, draft and review controls as before. */
function entryDetailNodes(
  ui: ActivityUI,
  state: ActivityState,
  entry: ActivityEntry,
  now: number,
  actions: ActivityViewActions,
): ViewNode[] {
  if (entry.gone) return []
  if (entry.kind === 'ask' && entry.ask) return askDetail(ui, state, entry, entry.ask, actions)
  if (entry.kind === 'waiting' && entry.waiting) return waitingDetail(ui, entry.waiting)
  if (entry.kind === 'review' && entry.review) return reviewDetail(ui, state, entry, entry.review, actions)
  if (entry.kind === 'turn' && entry.turns) return turnDetail(ui, entry, entry.turns, now)
  if (entry.kind === 'turn_failed' && entry.failedTurn) return failedTurnDetail(ui, entry.failedTurn)
  return []
}

/** Status shown under the title (Orca 「已完成」 slot, colored); receipts and errors live here in the detail page. */
function detailStatus(entry: ActivityEntry): { label: string; color?: Color } {
  if (entry.gone) {
    const label = entry.goneReason ?? '已处理'
    return { label, color: label.startsWith('已撤回') || label === '不再需要你' ? 'subtle' : 'success' }
  }
  if (entry.deliveryStatus === 'sending') return { label: '发送中…', color: 'subtle' }
  if (entry.deliveryStatus === 'pending_retry') return { label: '待送达', color: 'warning' }
  if (entry.kind === 'ask' && entry.ask?.staleNotice) return { label: entry.ask.staleNotice, color: 'error' }
  switch (entry.kind) {
    case 'ask':
      return { label: entry.ask?.blocked ? '等你回复' : '待答', color: 'warning' }
    case 'waiting':
      return { label: '等待', color: 'warning' }
    case 'review':
      return { label: '待过目', color: 'suggestion' }
    case 'turn':
      return { label: '对话记录' }
    case 'turn_failed':
      return { label: '失败', color: 'error' }
  }
}

/** What the session did, for the activity card header (Orca 「… 添加了此事项」). */
function activityVerb(kind: EntryKind): string {
  switch (kind) {
    case 'ask':
      return '提出了问题'
    case 'waiting':
      return '停下等待'
    case 'review':
      return '代你做了决定'
    case 'turn':
      return '更新了回复'
    case 'turn_failed':
      return '回合失败'
  }
}

function propertyRow(ui: ActivityUI, label: string, value: ViewNode[]) {
  const { Box, Text } = ui
  return Box({
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 'sm',
    children: [
      Box({ width: 6, flexShrink: 0, children: [Text({ size: 'footnote', dimColor: true, children: label })] }),
      Box({ flexDirection: 'column', flexGrow: 1, flexShrink: 1, minWidth: 0, gap: 'xs', children: value }),
    ],
  })
}

/**
 * Orca 「聊天 主聊天 ↗」 row: the session, 「打开会话 ↗」 when this session can be opened,
 * otherwise a hint for terminal sessions.
 */
function renderSessionProperty(ui: ActivityUI, entry: ActivityEntry, actions: ActivityViewActions) {
  const { Box, Text, Button } = ui
  const session = entry.session
  const target = session.surface === 'desktop'
  const quiet = (text: string) => Text({ size: 'caption', dimColor: true, wrap: 'truncate-end', maxLines: 1, children: text })
  const value: ViewNode[] = [
    Box({
      flexDirection: 'row',
      alignItems: 'center',
      gap: 'xs',
      children: [
        Box({ flexShrink: 0, children: [sourceIcon(ui, session.surface)] }),
        Box({
          flexShrink: 1,
          minWidth: 0,
          children: [Text({ size: 'footnote', wrap: 'truncate-end', maxLines: 1, children: session.title })],
        }),
        ...(target
          ? [
              Box({
                flexShrink: 0,
                children: [
                  Button({
                    key: `act_open_session_${entry.key}`,
                    plain: true,
                    label: '打开会话 ↗',
                    onPress: () => actions.onOpenSession(session.sessionId),
                  }),
                ],
              }),
            ]
          : []),
      ],
    }),
  ]
  if (!target) value.push(quiet('请到原终端查看'))
  return propertyRow(ui, '会话', value)
}

/**
 * Orca detail page (orca-home-detail.png), drawn in place of the list:
 *   ← 活动                                  N / total  ∧ ∨
 *   #N title
 *   status · session · time
 *   会话 / 目录 (compact context)
 *   活动: the reply, draft and review controls
 * The arrows walk the current filtered list as the list shows it.
 */
function renderDetailPage(
  ui: ActivityUI,
  state: ActivityState,
  derived: DerivedInbox,
  entry: ActivityEntry,
  index: number,
  now: number,
  actions: ActivityViewActions,
  rows?: number,
) {
  const { Box, Text, Button } = ui
  const total = derived.shownEntries.length
  const arrow = (key: string, label: string, svg: (stroke: string) => string, glyph: string, delta: -1 | 1, enabled: boolean) =>
    enabled
      ? Button({ key, plain: true, label, onPress: () => actions.onStepDetail(delta), children: [iconOrGlyph(ui, svg(ICON_STROKE), label, glyph, 15)] })
      : Box({ flexShrink: 0, children: [iconOrGlyph(ui, svg(ICON_STROKE_DIM), label, glyph, 15)] })

  const topRow = Box({
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 'sm',
    children: [
      Button({
        key: 'act_detail_back',
        plain: true,
        label: '返回活动',
        onPress: actions.onBackToList,
        children: [
          Box({
            flexDirection: 'row',
            alignItems: 'center',
            gap: 'xs',
            children: [iconOrGlyph(ui, SVG_ARROW_LEFT, '返回', '←', 14), Text({ size: 'footnote', dimColor: true, children: '活动' })],
          }),
        ],
      }),
      Box({
        flexDirection: 'row',
        alignItems: 'center',
        gap: 'sm',
        flexShrink: 0,
        children: [
          Text({ size: 'caption', dimColor: true, tabular: true, children: `${index + 1} / ${total}` }),
          arrow('act_detail_prev', '上一项', SVG_CHEVRON_UP, '∧', -1, index > 0),
          arrow('act_detail_next', '下一项', SVG_CHEVRON_DOWN, '∨', 1, index < total - 1),
        ],
      }),
    ],
  })

  const title = Box({
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 'xs',
    children: [
      Box({ flexShrink: 0, children: [Text({ size: 'heading', dimColor: true, tabular: true, children: `#${entry.number}` })] }),
      Box({ flexShrink: 1, minWidth: 0, children: [Text({ size: 'heading', weight: 'semibold', wrap: 'wrap',
        children: entry.kind === 'turn' ? `${entry.session.title}（${entry.session.turnsTotal} 轮）` : entry.title })] }),
    ],
  })

  const status = detailStatus(entry)
  const statusLine = Box({
    flexDirection: 'row',
    alignItems: 'center',
    gap: 'xs',
    children: [
      Box({ flexShrink: 0, children: [kindIcon(ui, entry.kind)] }),
      Box({
        flexShrink: 0,
        children: [Text({ size: 'footnote', weight: 'medium', ...(status.color ? { color: status.color } : {}), children: status.label })],
      }),
      Box({
        flexShrink: 1,
        minWidth: 0,
        children: [
          Text({
            size: 'footnote',
            dimColor: true,
            wrap: 'truncate-end',
            maxLines: 1,
            children: `· ${entry.session.projectName} · ${formatCoarseTimeAgo(entry.at, now)}`,
          }),
        ],
      }),
    ],
  })

  const context = Box({
    flexDirection: 'column',
    gap: 'xs',
    paddingTop: 'xs',
    children: [
      renderSessionProperty(ui, entry, actions),
    ],
  })

  const activity = entryDetailNodes(ui, state, entry, now, actions)

  return Box({
    flexDirection: 'column',
    ...(rows ? { minHeight: rows } : {}),
    paddingX: 'md',
    paddingTop: 'sm',
    paddingBottom: 'md',
    gap: 'sm',
    children: [
      topRow,
      Box({ flexDirection: 'column', gap: 'xs', children: [title, statusLine] }),
      context,
      ...(activity.length > 0
        ? [
            Box({
              flexDirection: 'column',
              gap: 'xs',
              paddingTop: 'xs',
              children: [
                Text({ size: 'footnote', dimColor: true, children: '活动' }),
                // Orca activity card: subtle rounded block, source and time on top, then the answer area.
                Box({
                  flexDirection: 'column',
                  gap: 'xs',
                  borderStyle: 'round',
                  borderColor: 'promptBorder',
                  borderDimColor: true,
                  backgroundColor: ROW_HOVER_BG,
                  paddingX: 'sm',
                  paddingY: 'xs',
                  children: [
                    Box({
                      flexDirection: 'row',
                      alignItems: 'center',
                      gap: 'xs',
                      children: [
                        Box({ flexShrink: 0, children: [sourceIcon(ui, entry.session.surface)] }),
                        Box({
                          flexGrow: 1,
                          flexShrink: 1,
                          minWidth: 0,
                          children: [
                            Text({
                              size: 'footnote',
                              wrap: 'truncate-end',
                              maxLines: 1,
                              children: `${entry.session.title} ${activityVerb(entry.kind)}`,
                            }),
                          ],
                        }),
                        Box({
                          flexShrink: 0,
                          children: [Text({ size: 'caption', dimColor: true, tabular: true, children: formatCoarseTimeAgo(entry.at, now) })],
                        }),
                      ],
                    }),
                    ...activity,
                  ],
                }),
              ],
            }),
          ]
        : []),
    ],
  })
}

/**
 * Orca parity (`ActivityInboxRow.tsx:217-260`, `inbox.png`, `answered.png`):
 * 3-line layout with NO right-hand text badge:
 *   Line 1: [14px Source SVG]  [Source (truncated first; session first in narrow mode)]  [fixed 1-line time/hover slot]
 *   Line 2:                    [Item title (semibold if unread)]
 *   Line 3:                    [12px Kind SVG] [#N · preview / quiet receipt] (single-line truncated, dim)
 */
function renderEntryRow(
  ui: ActivityUI,
  state: ActivityState,
  entry: ActivityEntry,
  now: number,
  actions: ActivityViewActions,
  narrow: boolean,
) {
  const { Box, Text } = ui
  const expanded = state.openedKey === entry.key
  const isUnreadVisual = entry.todo || (!entry.read && !entry.gone)
  const offlineTag = entry.session.online ? '' : ' · 未运行'
  const sourceTitle = narrow
    ? `${entry.session.title} · ${entry.session.projectName}${offlineTag}`
    : `${entry.session.projectName} · ${entry.session.title}${offlineTag}`

  const rowHeader = Box({
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 'xs',
    children: [
      Box({
        flexShrink: 0,
        paddingTop: 0.2,
        children: [sourceIcon(ui, entry.session.surface)],
      }),
      Box({
        flexDirection: 'column',
        flexGrow: 1,
        flexShrink: 1,
        minWidth: 0,
        children: [
          Box({
            flexDirection: 'row',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: 'xs',
            children: [
              Box({
                flexGrow: 1,
                flexShrink: 1,
                minWidth: 0,
                children: [
                  Text({
                    weight: isUnreadVisual ? 'semibold' : 'medium',
                    dimColor: Boolean(entry.gone),
                    wrap: 'truncate-end',
                    maxLines: 1,
                    children: sourceTitle,
                  }),
                ],
              }),
            ],
          }),
          Text({
            size: 'footnote',
            weight: isUnreadVisual ? 'semibold' : 'regular',
            dimColor: !isUnreadVisual || Boolean(entry.gone),
            wrap: 'truncate-end',
            maxLines: 1,
            children: entry.title,
          }),
          Box({
            flexDirection: 'row',
            alignItems: 'center',
            gap: 'xs',
            children: [
              Box({ flexShrink: 0, children: [kindIcon(ui, entry.kind)] }),
              Box({
                flexGrow: 1,
                flexShrink: 1,
                minWidth: 0,
                children: [
                  Text({
                    size: 'caption',
                    dimColor: true,
                    wrap: 'truncate-end',
                    maxLines: 1,
                    children: `#${entry.number} · ${entry.preview}`,
                  }),
                ],
              }),
            ],
          }),
        ],
      }),
    ],
  })

  const hoverActions = renderRowHoverActions(ui, entry, actions)

  // The icons get their own fixed slot right of the time, so they never cover it
  // (a transparent hover color on the time did not hide it in the Desktop pane).
  const rowChildren: ReturnType<ActivityUI['Box'] | ActivityUI['Text'] | ActivityUI['Button']>[] = [
    Box({
      flexDirection: 'row',
      alignItems: 'flex-start',
      children: [
        Box({
          flexGrow: 1,
          flexShrink: 1,
          minWidth: 0,
          children: [
            alignedButton(
              ui,
              `act_row_${entry.key}`,
              `${sourceTitle} · ${entry.title}`,
              () => actions.onOpenEntry(entry.key),
              rowHeader,
            ),
          ],
        }),
        // Outside the button, so it sits at the row's right edge whatever the content width.
        Box({
          width: TIME_SLOT_WIDTH,
          flexShrink: 0,
          flexDirection: 'row',
          justifyContent: 'flex-end',
          alignItems: 'center',
          children: [
            Text({
              size: 'caption',
              dimColor: true,
              tabular: true,
              wrap: 'truncate-end',
              maxLines: 1,
              children: formatCoarseTimeAgo(entry.at, now),
            }),
          ],
        }),
        Box({
          width: ACTION_SLOT_WIDTH,
          flexShrink: 0,
          position: 'relative',
          children: hoverActions ? [hoverActions] : [],
        }),
      ],
    }),
  ]

  return Box({
    key: `act_row_box_${entry.key}`,
    flexDirection: 'column',
    ...(expanded ? { backgroundColor: ROW_SELECTED_BG } : {}),
    hover: { backgroundColor: expanded ? ROW_SELECTED_HOVER_BG : ROW_HOVER_BG },
    paddingX: 'sm',
    paddingY: 'xs',
    gap: 'xs',
    children: rowChildren,
  })
}

function renderEmptyState(
  ui: ActivityUI,
  state: ActivityState,
  derived: DerivedInbox,
  actions: ActivityViewActions,
) {
  const { Box, Text, Button } = ui
  const hasFilterMismatch = state.filter !== 'all' && derived.counts.all > 0

  return Box({
    flexDirection: 'column',
    alignItems: 'center',
    paddingY: 'xl',
    paddingX: 'md',
    gap: 'sm',
    children: [
      iconOrGlyph(ui, SVG_CHECK_CHECK(ICON_STROKE), '已全部处理', '✓✓', 28),
      Text({
        weight: 'semibold',
        children: hasFilterMismatch ? '当前筛选下没有匹配事项' : '已全部处理',
      }),
      ...(hasFilterMismatch
        ? [
            Button({
              key: 'act_empty_show_all',
              label: '查看全部',
              variant: 'primary',
              onPress: () => actions.onSelectFilter('all'),
            }),
          ]
        : [
            Text({
              size: 'footnote',
              dimColor: true,
              wrap: 'wrap',
              children: '等待你回答的问题、卡住的会话、待过目的决定和最近的对话会显示在这里。运行中的工作留在任务面板。',
            }),
          ]),
    ],
  })
}

export function renderActivityPane(
  ui: ActivityUI,
  state: ActivityState,
  derived: DerivedInbox,
  now: number,
  actions: ActivityViewActions,
  rows?: number,
  columns = 80,
) {
  if (state.detailOpen && state.openedKey) {
    const index = derived.shownEntries.findIndex(entry => entry.key === state.openedKey)
    if (index >= 0) return renderDetailPage(ui, state, derived, derived.shownEntries[index]!, index, now, actions, rows)
  }
  const { Box, Text, Button } = ui
  const narrow = columns <= NARROW_COLUMNS_THRESHOLD
  const isCompletelyEmpty = derived.counts.all === 0 && derived.pendingCount === 0 && state.filter === 'all'

  // Header row matching Orca (`inbox.png`, `orca.png`, `ActivityInboxHeaderCount.tsx`, `ActivityInboxMarkAllRead.tsx`):
  // Left: "活动" + dim live count + fixed-slot "新活动 N" / "+N".
  // Right: "清除已读" (icon when narrow) + double-check "全部已读" icon.
  const markAllReadBtn = Button({
    key: 'act_mark_all_read',
    plain: true,
    label: '全部已读',
    dimColor: !derived.hasUnreadNews,
    onPress: actions.onMarkAllRead,
    children: [
      iconOrGlyph(
        ui,
        SVG_CHECK_CHECK(derived.hasUnreadNews ? ICON_STROKE : ICON_STROKE_DIM),
        '全部已读',
        '✓✓',
        15,
      ),
    ],
  })

  const clearReadBtn = isCompletelyEmpty
    ? null
    : narrow
      ? Button({
          key: 'act_clear_read',
          plain: true,
          label: '清除已读',
          dimColor: !derived.hasClearableRead,
          onPress: actions.onClearRead,
          children: [iconOrGlyph(ui, SVG_CLEAR, '清除已读', '×', 14)],
        })
      : Button({
          key: 'act_clear_read',
          label: '清除已读',
          dimColor: !derived.hasClearableRead,
          onPress: actions.onClearRead,
        })

  const headerRow = Box({
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 'xs',
    children: [
      Box({
        flexDirection: 'row',
        alignItems: 'center',
        gap: 'xs',
        children: [
          Text({ weight: 'semibold', children: '活动' }),
          ...(derived.visibleLiveCount > 0
            ? [Text({ size: 'footnote', dimColor: true, tabular: true, children: String(derived.visibleLiveCount) })]
            : []),
          ...(derived.pendingCount > 0
            ? [
                Button({
                  key: 'act_apply_pending',
                  label: narrow ? `+${derived.pendingCount}` : `新活动 ${derived.pendingCount}`,
                  variant: 'primary',
                  onPress: actions.onApplyPending,
                }),
              ]
            : []),
        ],
      }),
      Box({
        flexDirection: 'row',
        alignItems: 'center',
        gap: 'xs',
        children: [
          ...(clearReadBtn ? [clearReadBtn] : []),
          markAllReadBtn,
        ],
      }),
    ],
  })

  const tabs: { id: FilterTab; label: string }[] = narrow
    ? [
        { id: 'all', label: `全部${derived.counts.all}` },
        { id: 'todo', label: `待办${derived.counts.todo}` },
        { id: 'review', label: `过目${derived.counts.review}` },
        { id: 'unread', label: `未读${derived.counts.unread}` },
      ]
    : [
        { id: 'all', label: `全部 (${derived.counts.all})` },
        { id: 'todo', label: `待处理 (${derived.counts.todo})` },
        { id: 'review', label: `待过目 (${derived.counts.review})` },
        { id: 'unread', label: `未读 (${derived.counts.unread})` },
      ]

  const filterBar = isCompletelyEmpty
    ? null
    : Box({
        flexDirection: 'row',
        flexWrap: 'wrap',
        alignItems: 'center',
        gap: 'xs',
        children: tabs.map(tab =>
          Button({
            key: `act_tab_${tab.id}`,
            label: tab.label,
            variant: state.filter === tab.id ? 'primary' : 'secondary',
            onPress: () => actions.onSelectFilter(tab.id),
          }),
        ),
      })

  const listNodes = derived.shownEntries.length > 0
    ? derived.shownEntries.map(entry => renderEntryRow(ui, state, entry, now, actions, narrow))
    : [renderEmptyState(ui, state, derived, actions)]

  return Box({
    flexDirection: 'column',
    ...(rows ? { minHeight: rows } : {}),
    paddingX: 'md',
    paddingTop: 'sm',
    paddingBottom: 'md',
    gap: 'sm',
    children: [
      Box({
        flexDirection: 'column',
        gap: 'xs',
        children: [headerRow, ...(filterBar ? [filterBar] : [])],
      }),
      Box({ flexDirection: 'column', gap: 'xs', children: listNodes }),
    ],
  })
}
