export type SurfaceKind = 'desktop' | 'cli'

export type FilterTab = 'all' | 'todo' | 'review' | 'unread'

export type DeliveryStatus = 'sending' | 'delivered' | 'pending_retry'

export type ReplyReceipt = {
  askId: string
  answer: string
  via: 'option' | 'multi' | 'draft' | 'override'
  answeredAt: number
  deliveryStatus: DeliveryStatus
  deliveredAt?: number
  retryCount?: number
  note?: string
}

export type SupersededReply = {
  askId: string
  answer: string
  answeredAt: number
  status: 'stale_undelivered'
}

export type AskOption = {
  label: string
  detail?: string
  recommended?: boolean
}

export type AskItem = {
  kind: 'ask'
  blocked?: boolean
  resolution?: string
  number: number
  itemId: string
  sessionId: string
  /** Turn in which this item was registered or updated. */
  turnId: string
  /** The tool_use_id of the last substantive change. */
  askId: string
  title: string
  context: string
  question: string
  options: AskOption[]
  multiSelect?: boolean
  at: number
  /** Warning message shown inline when a stale submit was intercepted. */
  staleNotice?: string
  /** Replies sent on older askIds that were never delivered before the re-ask. */
  supersededReplies?: SupersededReply[]
  /** Receipt on the CURRENT askId. */
  reply?: ReplyReceipt
}

export type ReviewItem = {
  kind: 'review'
  revision: string
  number: number
  itemId: string
  sessionId: string
  title: string
  decision: string
  reason: string
  impact: string
  at: number
  /** Only set by clicking "已过目" or sending "改成…"; NEVER set by "全部标为已读". */
  reviewedAt?: number
  overrideReply?: ReplyReceipt
}

export type FailedTurnItem = {
  kind: 'turn_failed'
  number: number
  id: string
  sessionId: string
  turnId: string
  reason: 'failed' | 'rejected'
  title: string
  summary: string
  detail: string
  at: number
}

export type WaitingKind = 'permission' | 'ask_user_question' | 'input'

export type SessionWaiting = {
  number: number
  kind: WaitingKind
  /** First line of AskUserQuestion prompt or permission action summary. */
  summary: string
  detail: string
  since: number
}

export type TurnSummary = {
  /** Id and prompt of the initiating user turn, retained across background replies. */
  turnId: string
  title: string
  summary: string
  at: number
}

export type SessionRecord = {
  sessionId: string
  /** Display number for this session's aggregated turn row (#N). */
  turnRowNumber: number
  title: string
  /** Session repository root path (from $.session.root()), never a drifted shell cwd. */
  projectRoot: string
  /** Display project name derived from projectRoot basename. */
  projectName: string
  surface: SurfaceKind
  online: boolean
  /** Single live waiting state slot per session; overwritten on update, cleared to null on resume. */
  waiting: SessionWaiting | null
  /** User conversations in the 7-day window, including those beyond the 20 retained summaries. */
  turnsTotal: number
  /** Requests with a new answer or result since this row was last read. */
  turnsUnread: number
  /** Most recent turns (newest first, capped at 20). */
  turns: TurnSummary[]
}

export type EntryMark = {
  readAt?: number
  clearedAt?: number
}

export type DraftEntry = {
  /** For ask items, binds the draft to the askId active when the draft was captured. */
  askId?: string
  text: string
  createdAt: number
}

export type MultiCheckEntry = {
  askId: string
  selected: string[]
}

export type CommittedRank = {
  at: number
  top: boolean
}

export type OpenedSnapshot = {
  key: string
  number: number
  kind: 'ask' | 'waiting' | 'review' | 'turn' | 'turn_failed'
  title: string
  preview: string
  sessionId: string
  at: number
  goneReason: string
}

export type ActiveComposer = {
  /** Entry key that owns the single mounted Input (must match openedKey). */
  entryKey: string
  /** Draft storage key (`ask:<id>` | `blocked:<sessionId>` | `review:<id>`). */
  draftKey: string
  /** Bound askId for `ask` items so stale-version guard remains enforced. */
  askId?: string
  /** Seed text loaded when opening or re-editing; never updated on keystroke. */
  initialValue: string
  /** Monotonic revision so re-opening mounts a fresh Input key. */
  rev: number
}

export type FrozenListSnapshot = {
  /** Frozen visible row keys in exact display order while the user is reading. */
  shownKeys: string[]
  /** All entry keys that existed when freezing began (newer arrivals stay held until applied). */
  knownKeys: string[]
  /** Fallback snapshots so rows that leave the active pool stay in place dimmed while frozen. */
  snapshots: Record<string, OpenedSnapshot>
}

export type ActivityState = {
  filter: FilterTab
  openedKey: string | null
  /**
   * True while the pane shows the detail page of `openedKey` instead of the list (Orca same-pane
   * list → detail). Back keeps `openedKey`, so that row stays in place, selected.
   */
  detailOpen: boolean
  /** Snapshot of the last opened row so it stays in place even after leaving the active pool/filter (activity-inbox-opened.ts). */
  openedSnapshot: OpenedSnapshot | null
  /** Keys opened while viewing `unread`, kept visible until switching filter (ActivityInbox.tsx keptWhileUnreadsOnly). */
  keptWhileUnread: string[]
  /** Committed sort ranks for the current view to prevent jump-on-read (activity-inbox-order.ts). */
  committedRanks: Record<string, CommittedRank>
  /** Non-null while reading (scrolled down or row expanded) and background changes arrived. */
  frozen: FrozenListSnapshot | null
  /** At most one inline Input across the whole pane, strictly inside the currently expanded row. */
  composer: ActiveComposer | null
  composerRev: number
  sessions: Record<string, SessionRecord>
  asks: AskItem[]
  reviews: ReviewItem[]
  failedTurns: FailedTurnItem[]
  marks: Record<string, EntryMark>
  drafts: Record<string, DraftEntry>
  multiChecks: Record<string, MultiCheckEntry>
}
