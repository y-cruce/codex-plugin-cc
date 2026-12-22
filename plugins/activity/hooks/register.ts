import type { EngineInterface as Api, Register, SessionCompacted, SessionState } from 'claude-code'
import type { ActivityState, ReplyReceipt } from '../types/index.d.ts'
import { emptyState, mergeInbox, finishTurn, newSession, planNote, put, sessionSource, type Ledger, type TurnDisplay, type Wrap } from './activity.ts'

import { applyRecord, policy, recordTool, TOOL, versionOf, type Item } from './record.ts'
import { allocate, sessionKey, acknowledge, deliver, readAll, retry, saveMarks, submit, takeReplyNote, updateSession } from './store.ts'
import {
  applyPendingUpdates, buildMultiAnswerText, clearEntry, clearReadEntries, closeComposer, closeDetail,
  commitComposer, deriveInbox, isReviewPending, markAllRead, markEntryRead, markEntryUnread, openComposer, openDetail,
  setDraft, stepDetail, switchFilter, toggleMultiChoice,
} from './model.ts'
import { renderActivityPane, type ActivityUI, type ActivityViewActions } from './view.ts'

const PANE = 'activity'
let me = ''
let startup: Promise<string> | undefined
let awaitingDesktop = false
let state = emptyState()
let lastView = ''
let offset = 0
let listOffset = 0
let restore: number | null = null
let lastBeat = 0
let refreshing = false

const RESOLVE_LOCAL_SESSION_PY = `
import hashlib, json, sys
from pathlib import Path
cli = sys.argv[1]
hits = []
for p in (Path.home() / ".config/Claude/claude-code-sessions").glob("*/*/local_*.json"):
    try:
        d = json.loads(p.read_bytes())
    except (OSError, ValueError):
        continue
    if isinstance(d, dict) and d.get("cliSessionId") == cli and d.get("sessionId") == p.stem and not d.get("isArchived"):
        hits.append(d)
if len(hits) != 1:
    print(json.dumps({"error": "%d matches" % len(hits)}))
    sys.exit(2)
sid = hits[0]["sessionId"]
print(json.dumps({"title": hits[0].get("title") or "", "cwd": hits[0].get("cwd") or "", "token": hashlib.sha256(sid.encode()).hexdigest()[:32]}, ensure_ascii=False))
`

async function lookup($: Api, id: string) {
  const out = await $.process.run(['python3', '-I', '-c', RESOLVE_LOCAL_SESSION_PY, id], {timeoutMs: 2000})
  if (out.exitCode === 0) return JSON.parse(out.stdout) as { title: string, cwd: string, token: string }
}

// Each Desktop conversation has its own plugin instance and selected pane.
type Jump = {
  at: number, offset: number, listOffset: number
  view: Pick<ActivityState, 'filter' | 'openedKey' | 'openedSnapshot' | 'committedRanks' | 'frozen'>
}

async function openSession($: Api, id: string) {
  if (id === me) return
  const target = await lookup($, id)
  if (!target?.token) throw new Error('本机没有对应的 Desktop 会话')
  const key = 'jump:' + id
  const { filter, openedKey, openedSnapshot, committedRanks, frozen } = state
  const view = { filter, openedKey, openedSnapshot, committedRanks, frozen }
  await $.store.set(key, { at: Date.now(), offset, listOffset, view } satisfies Jump)
  try {
    const clicked = await $.process.run(['/usr/local/bin/dbus-notify-bridge.py','--click',target.token], {timeoutMs: 10000})
    if (clicked.exitCode !== 0) throw new Error('切换会话失败')
  } catch (error) {
    await $.store.delete(key)
    throw error
  }
}

async function resumeDetail($: Api) {
  const key = 'jump:' + await $.session.id()
  const jump = await $.store.get(key) as Jump | undefined
  if (!jump) return
  await $.store.delete(key)
  if (Date.now() - jump.at > 15000) return
  await ready($)
  // Restore navigation only. Reopening via openDetail would mark newer replies read.
  const { ledgers, marks, replies } = await readAll($)
  state = mergeInbox({ ...state, ...jump.view, detailOpen: true, composer: null }, ledgers, marks, replies, false, Date.now())
  restore = offset = jump.offset
  listOffset = jump.listOffset
  await $.ui.open({ id: PANE, title: '活动', focus: true, closeOnEscape: true })
}

function showError($: Api, error: unknown) {
  $.ui.toast('活动：' + String(error).slice(0, 120))
}

async function start($: Api) {
  me = await $.session.id()
  const info = await lookup($, me).catch(() => null)
  const surfaces = await $.session.surfaces()
  awaitingDesktop = !info?.title && !surfaces.includes('terminal')
  await initSession($, me, info?.cwd || await $.session.root(), info?.title || me.slice(0, 8), !!info || surfaces.includes('desktop'))
  await $.command.register({ name: 'activity', description: '打开跨会话活动收件箱' })
  lastBeat = Date.now()
  $.clock.every(3000, () => { void refresh($) })
  await refresh($)
  return me
}

function ready($: Api): Promise<string> {
  if (!startup) startup = start($).catch(error => { startup = undefined; throw error })
  return startup
}

async function openPane($: Api) {
  await ready($)
  const inbox = deriveInbox(state)
  // A completed row is only kept for the visit in which it was answered.
  if (!state.detailOpen && inbox.shownEntries.some(row => row.gone)) {
    change($, applyPendingUpdates(state))
  }
  await $.ui.open({ id: PANE, title: '活动', focus: true, closeOnEscape: true })
  // Older sessions may no longer be running to repair their own spare folder.
  const spares = new Set(inbox.allEntries.filter(row => row.session.projectRoot.includes('/spares/spare-')).map(row => row.sessionId))
  for (const id of spares) await bindDesktop($, id)
  if (spares.size) await refresh($)
}

function change($: Api, next: ActivityState) {
  const before = state.marks
  state = next
  if (before !== state.marks) void saveMarks($, before, state.marks).catch(err => showError($, err))
  $.ui.invalidate('ui.render')
}

function back($: Api) {
  offset = listOffset
  restore = listOffset
  change($, closeDetail(state))
}

async function refresh($: Api) {
  if (!me || refreshing) return
  refreshing = true
  try {
    const now = Date.now()
    if (now - lastBeat >= 30000) {
      await updateSession($, me, data => { data.seen = now })
      lastBeat = now
    }
    const { ledgers, marks, replies } = await readAll($)
    for (const r of replies) {
      if (r.to === me && r.from !== me && r.deliveryStatus === 'sending') await deliver($, r)
    }
    const next = mergeInbox(state, ledgers, marks, replies, !!state.detailOpen || offset > 0, now)
    const digest = JSON.stringify([next.sessions, next.asks, next.reviews, next.failedTurns, next.marks, Math.floor(now / 60000)])
    if (digest === lastView || state.composer) return
    lastView = digest
    const prior = state
    const was = prior.asks.find(i => prior.openedKey === 'ask:' + i.itemId)
    const current = was && next.asks.find(i => i.itemId === was.itemId)
    if (prior.detailOpen && was && current && (was.staleNotice || was.askId !== current.askId) && !current.reply && !current.resolution) {
      current.staleNotice = '问题已更新，请重新查看'
    }
    state = next
    const inbox = deriveInbox(state)
    const opened = inbox.shownEntries.find(i => i.key === state.openedKey)
    if (state.detailOpen && opened?.gone && !opened.ask && !opened.review && !deriveInbox(prior).shownEntries.find(i => i.key === state.openedKey)?.gone) {
      back($)
    } else {
      if (inbox.pendingCount && !deriveInbox(prior).pendingCount) $.ui.toast('收到新活动，当前阅读位置已保留')
      $.ui.invalidate('ui.render')
    }
  } catch (error) {
    $.ui.log(String(error), { to: 'debug' })
  } finally { refreshing = false }
}

function find(id: string) {
  return state.asks.find(i => i.itemId === id) ?? state.reviews.find(i => i.itemId === id)
}

async function send($: Api, item: Item, version: string, answer: string, via: ReplyReceipt['via']) {
  const key = item.kind + ':' + item.itemId
  const draft = state.drafts[key]
  if (draft?.askId && draft.askId !== versionOf(item) && via !== 'option') {
    $.ui.toast('草稿对应旧问题，请按新问题重写')
    return
  }
  await submit($, me, item, version, answer, via)
  if (draft) state = setDraft(state, key, '', Date.now())
}

function actions($: Api): ActivityViewActions {
  const now = Date.now()
  const run = (job: Promise<unknown>) => job.catch(error => showError($, error)).then(() => refresh($))
  const top = (s: ActivityState) => { restore = 0; offset = 0; change($, s) }
  // Opening a decision is reviewing it.
  const open = (s: ActivityState) => {
    top(s)
    const review = s.reviews.find(r => 'review:' + r.itemId === s.openedKey)
    if (review && isReviewPending(review)) void run(acknowledge($, review))
  }
  return {
    onSelectFilter: filter => top(switchFilter(state, filter)),
    onApplyPending: () => top(applyPendingUpdates(state)),
    onOpenEntry: key => { listOffset = offset; open(openDetail(state, key, Date.now())) },
    onBackToList: () => back($),
    onStepDetail: delta => open(stepDetail(state, delta, Date.now())),
    onOpenComposer: (key, draftKey, text, askId) => change($, openComposer(state, key, draftKey, text, askId)),
    onSubmitComposer: (key, text) => {
      const draft = state.composer
      change($, commitComposer(state, key, text, Date.now()))
      if (draft?.entryKey === key && text.trim()) {
        void $.ui.focus({ requestId: PANE, key: 'act_draft_send_' + draft.draftKey }).catch(error => showError($, error))
      }
    },
    onCancelComposer: () => change($, closeComposer(state)),
    onAnswerAskOption: (id, version, text) => run(send($, find(id)!, version, text, 'option')),
    onSubmitAskDraft: (id, version) => run(send($, find(id)!, version, state.drafts['ask:' + id]?.text ?? '', 'draft')),
    onToggleMulti: (id, version, label) => change($, toggleMultiChoice(state, id, version, label)),
    onSubmitMulti: (id, version) => {
      const item = state.asks.find(i => i.itemId === id)!
      const selected = state.multiChecks[id]
      const text = buildMultiAnswerText(item.options, selected?.askId === version ? selected.selected : [], state.drafts['ask:' + id]?.text)
      return run(send($, item, version, text, 'multi'))
    },
    onClearDraft: key => change($, setDraft(state, key, '', now)),
    onRefreshStaleAsk: id => {
      const asks = state.asks.map(a => a.itemId === id ? { ...a, staleNotice: undefined } : a)
      change($, { ...state, asks })
    },
    onRetry: id => run(retry($, me, find(id)!)),
    onMarkRead: key => change($, markEntryRead(state, key, Date.now())),
    onMarkUnread: key => change($, markEntryUnread(state, key)),
    onMarkAllRead: () => change($, markAllRead(state, Date.now())),
    onClearRead: () => change($, clearReadEntries(state, Date.now())),
    onClearEntry: key => change($, clearEntry(state, key, Date.now())),
    onOpenSession: id => openSession($, id).catch(error => showError($, error)),
  }
}

let turnId = ''
let working = false
let wrap: Wrap = {}
let fromActivity = false
let nextSource: 'person' | 'reply' | undefined
let display: TurnDisplay | undefined
type Pending = { kind: 'permission' | 'ask_user_question', summary: string, detail: string }
// Tool calls in flight, so a wait on the person can say what it is waiting on.
const calls = new Map<object, Pending>()

function pendingOf(e: Record<string, unknown>): Pending {
  const text = (value: unknown) => typeof value === 'string' ? value.trim() : ''
  if (e.tool === 'AskUserQuestion') {
    const questions = (e.questions as { question?: string, options?: { label?: string, description?: string }[] }[] | undefined) ?? []
    const detail = questions.map(q => [text(q.question), ...(q.options ?? []).map(o =>
      '· ' + text(o.label) + (text(o.description) ? '：' + text(o.description) : ''))].join('\n')).join('\n')
    return { kind: 'ask_user_question', summary: text(questions[0]?.question).split('\n')[0], detail: detail.slice(0, 800) }
  }
  const target = text(e.command) || text(e.file_path) || text(e.notebook_path) || text(e.url) || text(e.path)
  return { kind: 'permission', summary: '等待权限确认：' + text(e.tool), detail: [text(e.description), target].filter(Boolean).join('\n').slice(0, 400) }
}
const polling = new Set(['mcp__codex__status', 'mcp__codex__tasks', 'TaskOutput', 'TaskList', 'TaskGet', 'ToolSearch'])

async function initSession($: Api, id: string, root: string, title: string, desktop: boolean) {
  const key = sessionKey(id)
  const existing = await $.store.get(key) as Ledger | undefined
  if (existing) {
    await updateSession($, id, data => {
      data.seen = Date.now()
      data.session.waiting = null
      Object.assign(data.session, sessionSource(root, title, desktop))
    })
  } else {
    await $.store.set(key, newSession(id, root, title, desktop, await allocate($)))
  }
  await $.tool.register({ ...recordTool, name: 'record' })
  $.ui.invalidate('tool.offer')
}

// Desktop starts spare processes before assigning the real folder and title.
// Recheck once the session is in use. Never reinitialize its activity ledger.
async function bindDesktop($: Api, id: string) {
  const info = await lookup($, id).catch(() => null)
  if (!info) return
  await updateSession($, id, data => {
    Object.assign(data.session, sessionSource(info.cwd || data.session.projectRoot, info.title || data.session.title, true))
  })
  if (id === me) awaitingDesktop = !info.title
}

async function setWaiting($: Api, id: string, state: SessionState) {
  const d = await $.store.get(sessionKey(id)) as Ledger
  if (!d || (!d.session.waiting && state.status !== 'waiting')) return
  const n = state.status === 'waiting' ? d.session.waiting?.number ?? await allocate($) : 0
  const permission = state.waitingFor === 'permission prompt'
  const pending = [...calls.values()]
  const call = pending.find(c => c.kind === 'ask_user_question') ?? (permission ? pending.at(-1) : undefined)
  await updateSession($, id, data => {
    data.session.waiting = state.status !== 'waiting' ? null : {
      number: n, since: Date.now(), kind: call?.kind ?? (permission ? 'permission' : 'input'),
      summary: call?.summary || (permission ? '等待权限确认' : '等待输入'),
      detail: [call?.detail, '请到原会话处理。'].filter(Boolean).join('\n')
    }
  })
}

export const register: Register = on => {
  on('session.attach', { surface: 'desktop' }, async ($, e, next) => {
    const out = await next(e)
    await resumeDetail($).catch(error => showError($, error))
    return out
  })
  on('session.start', async ($, e, next) => {
    const out = await next(e)
    await ready($)
    return out
  })
  on('prompt.submit', async ($, e, next) => {
    const id = await ready($)
    if (e.turnId) return next(e)
    fromActivity = e.origin?.kind === 'plugin' && e.origin.name === 'activity'
    if (fromActivity || e.command || e.isMeta || e.origin?.kind === 'task-notification') return next(e)
    // A turn.start append can miss the first request and survive as a stale note next turn.
    const data = await $.store.get(sessionKey(id)) as Ledger
    const note = planNote(data)
    const entered = await next(note.text ? { ...e, context: [...(e.context ?? []), note.text] } : e)
    if (entered.drop === undefined && (note.signature !== data.lastList || note.due)) {
      await updateSession($, id, current => {
        current.lastList = note.signature
        if (note.due) current.reminderAt = data.work
      })
    }
    return entered
  })
  on('tool.offer', { tool: 'mcp__activity__record' }, (_, e, next) =>
    e.agentId ? { isOffered: false } : next(e))
  on('prompt.compose', async (_, e, next) => {
    const result = await next(e)
    if (!e.tools.includes(TOOL) || e.traits.includes('teammate')) return result
    return { sections: [...result.sections, { id: 'activity:policy', scope: 'session', text: policy }] }
  })
  on('tool.call', { tool: 'mcp__activity__record' }, async ($, e) => {
    if (e.agentId) return { deny: '请向主会话报告，由主会话登记。' }
    const { tool, tool_use_id, agentId, requestMeta, consent, ...args } = e
    const id = await ready($)
    try {
      let number = 0
      let result = ''
      await updateSession($, id, async data => {
        const out = applyRecord(data.items, args, id, turnId, tool_use_id, 0, Date.now())
        if (!out.item.number) {
          number ||= await allocate($)
          out.item.number = number
          result = '已登记 #' + number + ' itemId=' + out.item.itemId
        } else result = out.result
        if (data.items.includes(out.item)) return false
        put(data, out.item)
      })
      void refresh($)
      return result ? { result } : { deny: '当前会话未就绪。' }
    } catch (error) {
      return { deny: String(error) }
    }
  })
  // Use the prompt that actually entered the conversation. A submission
  // typed over a running turn carries the old id, and can still be dropped.
  on('session.append', { door: 'prompt' }, async ($, e, next) => {
    if (e.agentId) return next(e)
    const origin = e.origin
    nextSource = undefined
    if (!e.message.isMeta && (origin.kind === 'composer' || origin.kind === 'bridge' || origin.kind === 'slack-ping')) {
      nextSource = 'person'
    } else if (origin.kind === 'plugin' || origin.kind === 'task-notification' ||
               (origin.kind === 'channel' && origin.server === 'plugin:codex:director')) {
      nextSource = 'reply'
    }
    if (origin.kind === 'plugin' && 'name' in origin && origin.name === 'activity' && origin.asUser) {
      fromActivity = true
      const text = e.message.content.filter(block => block.type === 'text').map(block => block.text).join('')
      const note = takeReplyNote(text)
      if (note) await $.session.append({ message: { type: 'user', content: [{ type: 'text', text: note }] } })
    }
    return next(e)
  })
  on('turn.start', async ($, e, next) => {
    if (!e.agentId) {
      turnId = e.turnId
      display = nextSource === 'person' ? { prompt: e.text } : nextSource
      nextSource = undefined
      wrap = {}
      working = false
      const id = await ready($)
      if (awaitingDesktop) await bindDesktop($, id)
    }
    return next(e)
  })
  on('tool.call', async (_, e, next) => {
    const key = {}
    calls.set(key, pendingOf(e as unknown as Record<string, unknown>))
    try {
      if (e.agentId || e.tool === TOOL) return await next(e)
      if (e.tool === 'mcp__ccd_turn__wrap_up') {
        const result = await next(e)
        if (!result.deny) wrap = { ask: e.ask as string, blocked: e.blocked === true, recap: e.recap as string, actions: e.actions as Wrap['actions'] }
        return result
      }
      if (!polling.has(e.tool)) working = true
      return await next(e)
    } finally { calls.delete(key) }
  })
  on('session.state', async ($, e, next) => {
    const out = await next(e)
    await setWaiting($, await ready($), e)
    void refresh($)
    return out
  })
  on('turn.complete', async ($, e, next) => {
    const out = await next(e)
    if (!e.agentId && !e.isAborted) {
      const id = await ready($)
      if (awaitingDesktop) await bindDesktop($, id)
      let number = 0
      await updateSession($, id, async data => {
        const blocked = finishTurn(data, e, wrap, working && !fromActivity, 0, Date.now(), display)
        const newRow = e.reason === 'answer' ? blocked : data.failures[0]
        if (newRow && !newRow.number) newRow.number = (number ||= await allocate($))
      })
      void refresh($)
    }
    if (!e.agentId) fromActivity = false
    return out
  })
  on('session.compact', async ($, e, next) => {
    const out = await next(e)
    if (e.agentId || e.trigger === 'precompute' || !('messages' in out) || !out.messages) return out
    const id = await ready($)
    const data = await $.store.get(sessionKey(id)) as Ledger
    const note = planNote(data, true)
    if (!note.text) return out
    await updateSession($, id, current => { current.lastList = note.signature })
    const text = '<system-reminder>\n' + note.text + '\n</system-reminder>'
    const compacted = out as SessionCompacted
    return { ...compacted, messages: [...compacted.messages, { role: 'user', text, toolUses: [] }] }
  })
  on('session.end', async ($, e, next) => {
    const id = await $.session.id()
    await updateSession($, id, data => { data.session.waiting = null; data.seen = 0 })
    return next(e)
  })

  on('command.run', { command: 'activity' }, async $ => {
    await openPane($)
    return { text: '已打开活动' }
  })
  on('ui.scroll', { requestId: PANE }, (_, e, next) => {
    if (e.origin.kind === 'person') offset = e.offset
    else if (restore !== null) {
      const saved = restore
      restore = null
      return next({ ...e, offset: saved })
    }
    return next(e)
  })
  on('ui.render', { component: 'ContextMenu', surface: 'desktop' }, ($, e) =>
    $.ui.resolve(e).Button({ key: 'open_activity', label: deriveInbox(state).statusBarText, onPress: () => openPane($) }))
  on('ui.render', { component: 'AbovePrompt' }, ($, e, next) => {
    if (!startup) $.clock.after(0, () => { void ready($).catch(error => showError($, error)) })
    if (e.surface === 'desktop' || e.props.hasSurvey) return next(e)
    const { Button, Box } = $.ui.resolve(e)
    const label = deriveInbox(state).statusBarText
    const activity = Button({ key: 'open_activity', label, variant: 'secondary', onPress: () => { void openPane($) } })
    return Box({ key: 'activity_only', flexDirection: 'row', justifyContent: 'flex-end', children: [activity] })
  })
  on('ui.render', { component: 'Pane', requestId: PANE }, ($, e) => {
    const ui = $.ui.resolve(e) as ActivityUI
    const tree = renderActivityPane(ui, state, deriveInbox(state), Date.now(), actions($), e.props.scroll?.bodyRows, e.props.bodyColumns)
    if (restore !== null) void $.ui.scroll({ in: PANE, to: restore ? 'end' : 'start' }).catch(() => { restore = null })
    return tree
  })
}
