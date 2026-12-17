import type {
  ActivityState,
  AskItem,
  AskOption,
  CommittedRank,
  DeliveryStatus,
  FailedTurnItem,
  FilterTab,
  FrozenListSnapshot,
  OpenedSnapshot,
  ReviewItem,
  SessionRecord,
  SessionWaiting,
  TurnSummary,
} from '../types/index.d.ts'

export type EntryKind = 'ask' | 'waiting' | 'review' | 'turn' | 'turn_failed'

export type ActivityEntry = {
  key: string
  number: number
  kind: EntryKind
  sessionId: string
  session: SessionRecord
  at: number
  title: string
  preview: string
  /** Active to-do (待答 / 等你回复 / 等待): cannot be cleared or marked read. */
  todo: boolean
  /** True if news row has been read. To-dos always render as unread (false). */
  read: boolean
  /** Kept in place solely because it is the currently opened row after leaving active pool/filter. */
  openedOnly?: boolean
  /** True once the underlying live condition ended (answered & delivered, reviewed, resumed). */
  gone?: boolean
  goneReason?: string
  /** Underlying payload reference for rendering expanded detail. */
  ask?: AskItem
  waiting?: SessionWaiting
  review?: ReviewItem
  failedTurn?: FailedTurnItem
  turns?: TurnSummary[]
  /** Delivery status for entries with a reply receipt. */
  deliveryStatus?: DeliveryStatus
}

export type FilterCounts = Record<FilterTab, number>

/**
 * Normalizes a question string for exact-match deduplication between `record` asks
 * and `wrap_up.blocked`: trims ends, collapses whitespace, and strips trailing ? / ？.
 */
export function normalizeQuestionText(text: string): string {
  return text
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/[?？]+$/g, '')
    .trim()
}

/**
 * Orca parity: `BotItemQuickReplyRows.tsx:47-49` — recommended option first, others preserve agent order.
 */
export function orderAskOptions(options: readonly AskOption[]): AskOption[] {
  return [
    ...options.filter(option => option.recommended),
    ...options.filter(option => !option.recommended),
  ]
}

/**
 * Coarse relative time (Orca `short-time-ago.ts` + Chinese labels, never ticking by seconds).
 */
export function formatCoarseTimeAgo(timestamp: number, now: number): string {
  const delta = Math.max(0, now - timestamp)
  if (delta < 60_000) return '刚刚'
  const minutes = Math.floor(delta / 60_000)
  if (minutes < 60) return `${minutes} 分钟`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} 小时`
  if (hours < 48) return '昨天'
  return `${Math.floor(hours / 24)} 天`
}

export function isAskActiveTodo(item: AskItem): boolean {
  if (!item.reply) return true
  return item.reply.deliveryStatus === 'sending'
}

export function isReviewPending(item: ReviewItem): boolean {
  return item.reviewedAt === undefined
}

/**
 * Orca parity: `activity-inbox-entry-state.ts:6-28`.
 */
export function isEntryNews(entry: ActivityEntry): boolean {
  return !entry.todo && !entry.gone
}

export function isEntryClearable(entry: ActivityEntry): boolean {
  if (!isEntryNews(entry)) return false
  if (entry.kind === 'review') return false
  if (entry.deliveryStatus === 'pending_retry' || entry.deliveryStatus === 'sending') return false
  return true
}

/**
 * Orca parity: `activity-inbox-entry-state.ts:18-20`.
 */
export function needsInboxAttention(entry: ActivityEntry): boolean {
  return entry.todo || !entry.read
}

/**
 * Orca parity: `activity-inbox-order.ts:7-9`.
 */
export function sortsAsUnread(entry: ActivityEntry): boolean {
  return entry.todo || !entry.read
}

function isMarkRead(state: ActivityState, key: string, at: number): boolean {
  const readAt = state.marks[key]?.readAt
  return readAt !== undefined && readAt >= at
}

function isMarkCleared(state: ActivityState, key: string, at: number): boolean {
  const clearedAt = state.marks[key]?.clearedAt
  return clearedAt !== undefined && clearedAt >= at
}

function buildActiveEntries(state: ActivityState): ActivityEntry[] {
  const entries: ActivityEntry[] = []

  // 1. Explicit asks and blocked wrap-ups share the same response lifecycle.
  for (const item of state.asks) {
    const session = state.sessions[item.sessionId]
    if (!session) continue
    const key = `ask:${item.itemId}`
    const delivered = item.reply?.deliveryStatus === 'delivered'
    if (delivered || item.resolution) continue
    const pendingRetry = item.reply?.deliveryStatus === 'pending_retry'
    const sending = item.reply?.deliveryStatus === 'sending'
    const preview = sending
      ? `发送中「${item.reply!.answer}」…`
      : pendingRetry
        ? `待送达· 「${item.reply!.answer}」`
        : item.staleNotice
          ? item.staleNotice
          : item.context || item.question
    entries.push({
      key,
      number: item.number,
      kind: 'ask',
      sessionId: item.sessionId,
      session,
      at: item.at,
      title: item.title,
      preview,
      todo: isAskActiveTodo(item),
      read: pendingRetry ? true : false,
      ask: item,
      deliveryStatus: item.reply?.deliveryStatus,
    })
  }

  // 2. Per-session live waiting slot, and aggregated normal turns.
  for (const session of Object.values(state.sessions)) {
    if (session.waiting) {
      const key = `waiting:${session.sessionId}`
      entries.push({
        key,
        number: session.waiting.number,
        kind: 'waiting',
        sessionId: session.sessionId,
        session,
        at: session.waiting.since,
        title: session.waiting.summary,
        preview: session.waiting.detail,
        todo: true,
        read: false,
        waiting: session.waiting,
      })
    }

    if (session.turns.length > 0 && session.turnsTotal > 0) {
      const latest = session.turns[0]!
      const key = `turn:${session.sessionId}`
      if (!isMarkCleared(state, key, latest.at)) {
        const read = session.turnsUnread === 0 && isMarkRead(state, key, latest.at)
        const count = session.turnsUnread > 0
          ? `${session.turnsTotal} 轮 · ${session.turnsUnread} 未读`
          : `${session.turnsTotal} 轮`
        entries.push({
          key,
          number: session.turnRowNumber,
          kind: 'turn',
          sessionId: session.sessionId,
          session,
          at: latest.at,
          title: `${count} · ${latest.title}`,
          preview: latest.summary,
          todo: false,
          read,
          turns: session.turns,
        })
      }
    }
  }

  // 3. Decisions awaiting review ("代你决定·待过目")
  for (const item of state.reviews) {
    if (!isReviewPending(item)) continue
    const session = state.sessions[item.sessionId]
    if (!session) continue
    const key = `review:${item.itemId}`
    const overrideSending = item.overrideReply?.deliveryStatus === 'sending'
    entries.push({
      key,
      number: item.number,
      kind: 'review',
      sessionId: item.sessionId,
      session,
      at: item.at,
      title: item.title,
      preview: overrideSending
        ? `发送中「${item.overrideReply!.answer}」…`
        : `${item.decision} 影响：${item.impact}`,
      todo: false,
      read: isMarkRead(state, key, item.at),
      review: item,
      deliveryStatus: item.overrideReply?.deliveryStatus,
    })
  }

  // 4. Failed / rejected turns (shown individually, never collapsed into normal turns)
  for (const item of state.failedTurns) {
    const session = state.sessions[item.sessionId]
    if (!session) continue
    const key = `failed:${item.id}`
    if (isMarkCleared(state, key, item.at)) continue
    entries.push({
      key,
      number: item.number,
      kind: 'turn_failed',
      sessionId: item.sessionId,
      session,
      at: item.at,
      title: item.title,
      preview: item.summary,
      todo: false,
      read: isMarkRead(state, key, item.at),
      failedTurn: item,
    })
  }

  return entries
}

function buildGonePlaceholder(
  state: ActivityState,
  snap: OpenedSnapshot,
): ActivityEntry | null {
  const session = state.sessions[snap.sessionId]
  if (!session) return null
  const key = snap.key

  if (snap.kind === 'ask') {
    const itemId = key.slice('ask:'.length)
    const ask = state.asks.find(candidate => candidate.itemId === itemId)
    const receipt = ask?.reply ? `已回复「${ask.reply.answer}」` : ask?.resolution ?? '不再需要你'
    return {
      key,
      number: snap.number,
      kind: 'ask',
      sessionId: snap.sessionId,
      session,
      at: snap.at,
      title: ask ? ask.title : snap.title,
      preview: receipt,
      todo: false,
      read: true,
      openedOnly: true,
      gone: true,
      goneReason: receipt,
      ask,
      deliveryStatus: ask?.reply?.deliveryStatus,
    }
  }

  if (snap.kind === 'review') {
    const itemId = key.slice('review:'.length)
    const review = state.reviews.find(candidate => candidate.itemId === itemId)
    const receipt = review?.overrideReply
      ? `已改派「${review.overrideReply.answer}」`
      : '已过目'
    return {
      key,
      number: snap.number,
      kind: 'review',
      sessionId: snap.sessionId,
      session,
      at: snap.at,
      title: review ? review.title : snap.title,
      preview: receipt,
      todo: false,
      read: true,
      openedOnly: true,
      gone: true,
      goneReason: receipt,
      review,
      deliveryStatus: review?.overrideReply?.deliveryStatus,
    }
  }

  if (snap.kind === 'waiting') {
    return {
      key,
      number: snap.number,
      kind: 'waiting',
      sessionId: snap.sessionId,
      session,
      at: snap.at,
      title: snap.title,
      preview: '已恢复运行',
      todo: false,
      read: true,
      openedOnly: true,
      gone: true,
      goneReason: '已恢复运行',
    }
  }

  return {
    key,
    number: snap.number,
    kind: snap.kind,
    sessionId: snap.sessionId,
    session,
    at: snap.at,
    title: snap.title,
    preview: snap.goneReason || '已处理',
    todo: false,
    read: true,
    openedOnly: true,
    gone: true,
    goneReason: snap.goneReason || '已处理',
  }
}

/**
 * Orca parity: `activity-inbox-opened.ts:11-44`.
 */
function withOpenedEntry(
  state: ActivityState,
  activeEntries: ActivityEntry[],
): ActivityEntry[] {
  const openedKey = state.openedKey
  if (!openedKey) return activeEntries
  if (activeEntries.some(entry => entry.key === openedKey)) return activeEntries
  const snap = state.openedSnapshot
  if (!snap || snap.key !== openedKey) return activeEntries
  const placeholder = buildGonePlaceholder(state, snap)
  return placeholder ? [...activeEntries, placeholder] : activeEntries
}

/**
 * Orca parity: `activity-inbox-order.ts:24-43`.
 */
export function orderEntries(
  committedRanks: Readonly<Record<string, CommittedRank>>,
  entries: readonly ActivityEntry[],
): { ordered: ActivityEntry[]; ranks: Record<string, CommittedRank> } {
  const ranks: Record<string, CommittedRank> = {}
  for (const entry of entries) {
    const kept = committedRanks[entry.key]
    ranks[entry.key] = kept !== undefined && kept.at === entry.at
      ? kept
      : { at: entry.at, top: sortsAsUnread(entry) }
  }
  const top = (entry: ActivityEntry): number => (ranks[entry.key]?.top ? 1 : 0)
  const ordered = [...entries].sort(
    (a, b) => top(b) - top(a) || b.at - a.at || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
  )
  return { ordered, ranks }
}

function matchesTabBase(entry: ActivityEntry, tab: FilterTab): boolean {
  if (entry.openedOnly || entry.gone) return false
  switch (tab) {
    case 'all':
      return true
    case 'todo':
      return entry.todo
    case 'review':
      return entry.kind === 'review' && Boolean(entry.review && isReviewPending(entry.review))
    case 'unread':
      return needsInboxAttention(entry)
  }
}

export type DerivedInbox = {
  allEntries: ActivityEntry[]
  shownEntries: ActivityEntry[]
  /** Live (non-openedOnly, non-gone) count for the header ("活动 N", Orca ActivityInboxHeaderCount). */
  visibleLiveCount: number
  counts: FilterCounts
  failedCount: number
  hasUnreadNews: boolean
  hasClearableRead: boolean
  /** Pending new/departed changes held back while the user is reading. */
  pendingCount: number
  nextRanks: Record<string, CommittedRank>
  statusBarText: string
}

export function deriveInbox(state: ActivityState): DerivedInbox {
  const active = buildActiveEntries(state)
  const frozen = state.frozen

  // When frozen while reading: hold newly arrived items out of the list & counts,
  // and keep departed frozen rows in place (dimmed as "已处理"/"已恢复") so nothing shifts.
  const knownSet = frozen ? new Set(frozen.knownKeys) : null
  const visibleActive = knownSet ? active.filter(entry => knownSet.has(entry.key)) : active
  const pendingNewCount = knownSet ? active.length - visibleActive.length : 0

  const activeByKey = new Map(visibleActive.map(entry => [entry.key, entry]))
  const withOpened = withOpenedEntry(state, visibleActive)
  const { ordered, ranks: nextRanks } = orderEntries(state.committedRanks, withOpened)

  const counts: FilterCounts = { all: 0, todo: 0, review: 0, unread: 0 }
  let failedCount = 0
  let hasUnreadNews = false
  let hasClearableRead = false

  for (const entry of visibleActive) {
    counts.all += 1
    if (matchesTabBase(entry, 'todo')) counts.todo += 1
    if (matchesTabBase(entry, 'review')) counts.review += 1
    if (matchesTabBase(entry, 'unread')) counts.unread += 1
    if (entry.kind === 'turn_failed') failedCount += 1
    if (isEntryNews(entry) && !entry.read) hasUnreadNews = true
    if (isEntryClearable(entry) && entry.read) hasClearableRead = true
  }

  let shownEntries: ActivityEntry[]
  let pendingDepartedCount = 0

  if (frozen) {
    shownEntries = []
    for (const key of frozen.shownKeys) {
      const live = activeByKey.get(key)
      if (live) {
        shownEntries.push(live)
        continue
      }
      const snap = (state.openedKey === key && state.openedSnapshot)
        ? state.openedSnapshot
        : frozen.snapshots[key]
      if (!snap) continue
      const placeholder = buildGonePlaceholder(state, snap)
      if (placeholder) {
        shownEntries.push(placeholder)
        if (state.openedKey !== key) pendingDepartedCount += 1
      }
    }
  } else {
    const keptSet = new Set(state.keptWhileUnread)
    shownEntries = ordered.filter(entry => {
      if (state.openedKey === entry.key) return true
      if (state.filter === 'unread' && keptSet.has(entry.key) && !entry.gone) return true
      return matchesTabBase(entry, state.filter)
    })
  }

  const pendingCount = pendingNewCount + pendingDepartedCount
  const visibleLiveCount = shownEntries.reduce(
    (total, entry) => (entry.openedOnly || entry.gone ? total : total + 1),
    0,
  )

  const parts: string[] = []
  if (counts.todo > 0) parts.push(`${counts.todo} 待处理`)
  if (counts.review > 0) parts.push(`${counts.review} 待过目`)
  if (pendingCount > 0) parts.push(`${pendingCount} 条新活动`)
  const statusBarText = parts.length > 0 ? `活动 · ${parts.join(' · ')}` : '活动'

  return {
    allEntries: ordered,
    shownEntries,
    visibleLiveCount,
    counts,
    failedCount,
    hasUnreadNews,
    hasClearableRead,
    pendingCount,
    nextRanks,
    statusBarText,
  }
}

export function freezeCurrentList(state: ActivityState): ActivityState {
  if (state.frozen) return state
  const derived = deriveInbox(state)
  const snapshots: Record<string, OpenedSnapshot> = {}
  for (const entry of derived.allEntries) {
    snapshots[entry.key] = makeSnapshot(entry)
  }
  const frozen: FrozenListSnapshot = {
    shownKeys: derived.shownEntries.map(entry => entry.key),
    knownKeys: derived.allEntries.map(entry => entry.key),
    snapshots,
  }
  return { ...state, frozen }
}

/**
 * Unfreezes the list, applies all held-back arrivals and removals in one shot,
 * and collapses any opened row so the caller can return cleanly to the top.
 */
export function applyPendingUpdates(state: ActivityState): ActivityState {
  const unfrozen: ActivityState = {
    ...state,
    frozen: null,
    composer: null,
    openedKey: null,
    openedSnapshot: null,
    detailOpen: false,
    keptWhileUnread: [],
    committedRanks: {},
  }
  return syncRanks(unfrozen)
}

function syncRanks(state: ActivityState): ActivityState {
  const { nextRanks } = deriveInbox(state)
  return { ...state, committedRanks: nextRanks }
}

function makeSnapshot(entry: ActivityEntry): OpenedSnapshot {
  return {
    key: entry.key,
    number: entry.number,
    kind: entry.kind,
    title: entry.title,
    preview: entry.preview,
    sessionId: entry.sessionId,
    at: entry.at,
    goneReason: '已处理',
  }
}

// ---------------------------------------------------------------------------
// Pure State Transitions
// ---------------------------------------------------------------------------

export function switchFilter(state: ActivityState, filter: FilterTab): ActivityState {
  if (state.filter === filter && !state.frozen && !state.composer) return state
  const nextBase: ActivityState = {
    ...state,
    filter,
    frozen: null,
    composer: null,
    keptWhileUnread: [],
    committedRanks: {},
    openedKey: null,
    openedSnapshot: null,
    detailOpen: false,
  }
  return syncRanks(nextBase)
}

export function toggleOpenRow(
  state: ActivityState,
  entryKey: string,
  now: number,
): ActivityState {
  if (state.openedKey === entryKey) {
    return syncRanks({
      ...state,
      openedKey: null,
      openedSnapshot: null,
      composer: null,
    })
  }
  const derived = deriveInbox(state)
  const target = derived.shownEntries.find(entry => entry.key === entryKey)
  if (!target) return state

  const nextMarks = { ...state.marks }
  let nextSessions = state.sessions
  const keptWhileUnread = state.filter === 'unread' && !state.keptWhileUnread.includes(entryKey)
    ? [...state.keptWhileUnread, entryKey]
    : state.keptWhileUnread

  if (isEntryNews(target) && !target.read) {
    nextMarks[entryKey] = { ...nextMarks[entryKey], readAt: now }
    if (target.kind === 'turn') {
      const session = state.sessions[target.sessionId]
      if (session && session.turnsUnread > 0) {
        nextSessions = {
          ...state.sessions,
          [target.sessionId]: { ...session, turnsUnread: 0 },
        }
      }
    }
  }

  return syncRanks({
    ...state,
    committedRanks: derived.nextRanks,
    openedKey: entryKey,
    openedSnapshot: makeSnapshot(target),
    composer: null,
    keptWhileUnread,
    marks: nextMarks,
    sessions: nextSessions,
  })
}

/** Shows the detail page of `entryKey` (marks it read and keeps it in place like an opened row). */
export function openDetail(state: ActivityState, entryKey: string, now: number): ActivityState {
  if (state.openedKey === entryKey) return { ...markEntryRead(state, entryKey, now), detailOpen: true }
  const opened = toggleOpenRow(state, entryKey, now)
  return opened.openedKey === entryKey ? { ...opened, detailOpen: true } : state
}

/** Back to the list: the opened row stays where it was, selected, with its receipt on line 3. */
export function closeDetail(state: ActivityState): ActivityState {
  return { ...state, detailOpen: false, composer: null }
}

/** Previous/next entry of the current filtered list, as the list shows it. */
export function stepDetail(state: ActivityState, delta: -1 | 1, now: number): ActivityState {
  const { shownEntries } = deriveInbox(state)
  const index = shownEntries.findIndex(entry => entry.key === state.openedKey)
  const target = index < 0 ? undefined : shownEntries[index + delta]
  return target ? openDetail(state, target.key, now) : state
}

/**
 * Opens the single inline Input strictly inside the currently expanded row.
 * Replaces any previous composer; ignored if `entryKey` is not currently expanded.
 */
export function openComposer(
  state: ActivityState,
  entryKey: string,
  draftKey: string,
  initialValue: string,
  askId?: string,
): ActivityState {
  if (state.openedKey !== entryKey) return state
  const nextRev = state.composerRev + 1
  return {
    ...state,
    composerRev: nextRev,
    composer: {
      entryKey,
      draftKey,
      askId,
      initialValue,
      rev: nextRev,
    },
  }
}

export function closeComposer(state: ActivityState): ActivityState {
  if (!state.composer) return state
  return { ...state, composer: null }
}

/**
 * Handles `Input.onSubmit` (Enter): stores non-empty text as a draft bound to the composer's
 * `askId` and closes the Input so the user confirms via the explicit "发送" button.
 */
export function commitComposer(
  state: ActivityState,
  entryKey: string,
  rawText: string,
  now: number,
): ActivityState {
  const composer = state.composer
  if (!composer || composer.entryKey !== entryKey) return state
  const trimmed = rawText.trim()
  if (!trimmed) {
    return { ...state, composer: null }
  }
  return {
    ...state,
    composer: null,
    drafts: {
      ...state.drafts,
      [composer.draftKey]: {
        askId: composer.askId,
        text: trimmed,
        createdAt: now,
      },
    },
  }
}

export function markEntryRead(
  state: ActivityState,
  entryKey: string,
  now: number,
): ActivityState {
  const derived = deriveInbox(state)
  const target = derived.allEntries.find(entry => entry.key === entryKey)
  if (!target || !isEntryNews(target) || target.read) return state
  const nextMarks = {
    ...state.marks,
    [entryKey]: { ...state.marks[entryKey], readAt: now },
  }
  let nextSessions = state.sessions
  if (target.kind === 'turn') {
    const session = state.sessions[target.sessionId]
    if (session && session.turnsUnread > 0) {
      nextSessions = {
        ...state.sessions,
        [target.sessionId]: { ...session, turnsUnread: 0 },
      }
    }
  }
  // Keep row in place under "未读" so marking read on hover never yanks rows out from under the pointer.
  const keptWhileUnread =
    state.filter === 'unread' && !state.keptWhileUnread.includes(entryKey)
      ? [...state.keptWhileUnread, entryKey]
      : state.keptWhileUnread
  return syncRanks({
    ...state,
    committedRanks: derived.nextRanks,
    keptWhileUnread,
    marks: nextMarks,
    sessions: nextSessions,
  })
}

export function markEntryUnread(state: ActivityState, entryKey: string): ActivityState {
  const derived = deriveInbox(state)
  const target = derived.allEntries.find(entry => entry.key === entryKey)
  if (!target || !isEntryNews(target)) return state
  const nextMarks = { ...state.marks }
  const current = nextMarks[entryKey]
  nextMarks[entryKey] = { ...current, readAt: undefined }
  let nextSessions = state.sessions
  if (target.kind === 'turn') {
    const session = state.sessions[target.sessionId]
    if (session) {
      nextSessions = {
        ...state.sessions,
        [target.sessionId]: { ...session, turnsUnread: Math.max(1, session.turnsUnread) },
      }
    }
  }
  return syncRanks({
    ...state,
    committedRanks: derived.nextRanks,
    marks: nextMarks,
    sessions: nextSessions,
  })
}

export function markAllRead(state: ActivityState, now: number): ActivityState {
  const derived = deriveInbox(state)
  const nextMarks = { ...state.marks }
  let nextSessions = state.sessions
  const newlyReadKeys: string[] = []
  let changed = false

  for (const entry of derived.allEntries) {
    if (!isEntryNews(entry) || entry.read) continue
    nextMarks[entry.key] = { ...nextMarks[entry.key], readAt: now }
    newlyReadKeys.push(entry.key)
    changed = true
    if (entry.kind === 'turn') {
      const session = nextSessions[entry.sessionId]
      if (session && session.turnsUnread > 0) {
        nextSessions = {
          ...nextSessions,
          [entry.sessionId]: { ...session, turnsUnread: 0 },
        }
      }
    }
  }
  if (!changed) return state
  const keptWhileUnread =
    state.filter === 'unread'
      ? [...new Set([...state.keptWhileUnread, ...newlyReadKeys])]
      : state.keptWhileUnread
  return syncRanks({
    ...state,
    committedRanks: derived.nextRanks,
    keptWhileUnread,
    marks: nextMarks,
    sessions: nextSessions,
  })
}

export function clearEntry(
  state: ActivityState,
  entryKey: string,
  now: number,
): ActivityState {
  const derived = deriveInbox(state)
  const target = derived.allEntries.find(entry => entry.key === entryKey)
  if (!target || !isEntryClearable(target)) return state
  const nextMarks = {
    ...state.marks,
    [entryKey]: { ...state.marks[entryKey], clearedAt: now },
  }
  const clearingOpened = state.openedKey === entryKey
  return syncRanks({
    ...state,
    committedRanks: derived.nextRanks,
    marks: nextMarks,
    openedKey: clearingOpened ? null : state.openedKey,
    openedSnapshot: clearingOpened ? null : state.openedSnapshot,
    composer: clearingOpened ? null : state.composer,
  })
}

export function clearReadEntries(state: ActivityState, now: number): ActivityState {
  const derived = deriveInbox(state)
  const nextMarks = { ...state.marks }
  const clearedKeys = new Set<string>()
  for (const entry of derived.allEntries) {
    if (!isEntryClearable(entry) || !entry.read) continue
    nextMarks[entry.key] = { ...nextMarks[entry.key], clearedAt: now }
    clearedKeys.add(entry.key)
  }
  if (clearedKeys.size === 0) return state
  const clearingOpened = state.openedKey !== null && clearedKeys.has(state.openedKey)
  return syncRanks({
    ...state,
    committedRanks: derived.nextRanks,
    marks: nextMarks,
    openedKey: clearingOpened ? null : state.openedKey,
    openedSnapshot: clearingOpened ? null : state.openedSnapshot,
    composer: clearingOpened ? null : state.composer,
  })
}

export function setDraft(
  state: ActivityState,
  draftKey: string,
  text: string,
  now: number,
  askId?: string,
): ActivityState {
  const trimmed = text.trim()
  const nextDrafts = { ...state.drafts }
  if (!trimmed) {
    delete nextDrafts[draftKey]
  } else {
    nextDrafts[draftKey] = { askId, text: trimmed, createdAt: now }
  }
  return { ...state, drafts: nextDrafts }
}

export function toggleMultiChoice(
  state: ActivityState,
  itemId: string,
  askId: string,
  label: string,
): ActivityState {
  const current = state.multiChecks[itemId]
  const base = current && current.askId === askId ? current.selected : []
  const nextSelected = base.includes(label)
    ? base.filter(one => one !== label)
    : [...base, label]
  return {
    ...state,
    multiChecks: {
      ...state.multiChecks,
      [itemId]: { askId, selected: nextSelected },
    },
  }
}

export function buildMultiAnswerText(
  options: readonly AskOption[],
  selected: readonly string[],
  extraDraft?: string,
): string {
  const selectedSet = new Set(selected)
  const orderedLabels = options.map(o => o.label).filter(label => selectedSet.has(label))
  const parts = [...orderedLabels]
  if (extraDraft?.trim()) parts.push(extraDraft.trim())
  return parts.join('、')
}
