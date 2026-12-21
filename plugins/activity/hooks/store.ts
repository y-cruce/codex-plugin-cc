import type { EngineInterface as Api } from 'claude-code'
import type { EntryMark, ReplyReceipt } from '../types/index.d.ts'
import { currentItem, LIVE, replyContext, settle, type Ledger, type Reply } from './activity.ts'
import { type Item, versionOf } from './record.ts'

type Marks = Record<string, EntryMark>
export const sessionKey = (sessionId: string) => 's:' + sessionId
const replyKey = (r: Reply) => 'reply:' + r.to + ':' + r.itemId + ':' + r.askId

// A counter and a per-session ledger are updated independently. Only retry the pure edit.
async function edit<T>($: Api, key: string, fn: (value: T | undefined) => T | undefined | Promise<T | undefined>) {
  for (;;) {
    const held = await $.store.get(key, { isVersioned: true })
    const value = await fn(held.value as T | undefined)
    if (value === undefined) return
    const result = await $.store.set(key, value, { ifVersion: held.version })
    if (result.isSet) return value
  }
}

export async function allocate($: Api): Promise<number> {
  return (await edit<number>($, 'sequence', n => (n ?? 0) + 1))!
}

export function updateSession($: Api, id: string, change: (data: Ledger) => boolean | void | Promise<boolean | void>) {
  return edit<Ledger>($, sessionKey(id), async data => {
    if (!data || await change(data) === false) return
    return data
  })
}

export async function saveMarks($: Api, before: Marks, after: Marks) {
  if (before === after) return
  const changed = Object.entries(after).filter(([key, mark]) => before[key] !== mark)
  if (changed.length) await edit<Marks>($, 'marks', current => ({ ...current, ...Object.fromEntries(changed) }))
}

export async function readAll($: Api) {
  const keys = await $.store.keys()
  const ledgers: Ledger[] = []
  const replies: Reply[] = []
  for (const key of keys) {
    if (!key.startsWith('s:') && !key.startsWith('reply:')) continue
    const value = await $.store.get(key)
    if (!value) continue
    if (key.startsWith('s:')) ledgers.push(value as Ledger)
    else replies.push(value as Reply)
  }
  const marks = (await $.store.get('marks') ?? {}) as Marks
  return { ledgers, marks, replies }
}

export async function acknowledge($: Api, review: Item) {
  await updateSession($, review.sessionId, data => {
    const current = data.items.find(i => i.itemId === review.itemId)
    if (current?.kind !== 'review' || versionOf(current) !== versionOf(review)) throw new Error('决定已更新，请重新查看')
    if (current.reviewedAt) return false
    current.reviewedAt = Date.now()
  })
}

const delivering = new Set<string>()
// Desktop can bypass the sending plugin's prompt.submit hook. Bind the note
// when the reply actually enters this session, not when the user starts editing.
const notes = new Map<Reply, string>()

export function takeReplyNote(text: string) {
  for (const [reply, note] of notes) {
    if (reply.answer !== text) continue
    notes.delete(reply)
    return note
  }
}

// Only the user operates the pane, so a reply pressed in any session is the user's answer.
// consent/asUser need the press in this process; a reply pressed in another session's pane arrives as plain text.
// consent cannot ride wait: false, so a press while this session is busy steers into the running turn instead.
export async function deliver($: Api, r: Reply, localPress = false) {
  const key = replyKey(r)
  if (delivering.has(key)) return
  delivering.add(key)
  try {
    const owner = await $.store.get(sessionKey(r.to)) as Ledger
    const item = owner && currentItem(owner, r)
    if (!item) {
      const latest = owner?.items.find(i => i.itemId === r.itemId)
      if (latest?.kind === 'ask' && !latest.reply) {
        await updateSession($, r.to, data => {
          const changed = data.items.find(i => i.itemId === r.itemId)
          if (changed?.kind !== 'ask') return false
          if (changed.resolution) changed.resolution += '（之前的面板回复未送达）'
          changed.supersededReplies = [{ askId: r.askId, answer: r.answer, answeredAt: r.answeredAt, status: 'stale_undelivered' }]
        })
      }
      await $.store.delete(key)
      return
    }
    const note = replyContext(item)
    const consented = localPress && ((await $.session.info()).state?.status ?? 'idle') === 'idle'
    if (consented) notes.set(r, note)
    const submitted = $.prompt.submit(consented
      ? { text: r.answer, consent: '用户在活动中提交回复', asUser: true }
      : { text: r.answer + '\n' + note, wait: false })
    // Start the authenticated submit under the press. Its promise can wait for an entire
    // running turn, so only the settlement continues after the 10-second handler returns.
    const done = finishDelivery($, r, submitted)
    if (localPress) void done.catch(err => $.ui.log(String(err), { to: 'debug' }))
    else await done
  } finally {
    delivering.delete(key)
  }
}

async function finishDelivery($: Api, r: Reply, submitted: ReturnType<Api['prompt']['submit']>) {
  const result = await submitted.catch(() => ({ drop: '未送达' }))
  notes.delete(r)
  if (result.drop !== undefined) {
    await $.store.set(replyKey(r), { ...r, deliveryStatus: 'pending_retry', note: '发送未被接受' })
    return
  }
  await updateSession($, r.to, d => settle(d, r, Date.now()))
  await $.store.delete(replyKey(r))
}

export async function submit($: Api, me: string, item: Item, version: string, answer: string, via: ReplyReceipt['via']) {
  const reply: Reply = {
    itemId: item.itemId, askId: version, to: item.sessionId, from: me, via,
    answer: answer.trim(), answeredAt: Date.now(), deliveryStatus: 'sending',
  }
  if (!reply.answer) return
  const owner = await $.store.get(sessionKey(reply.to)) as Ledger
  if (!owner || !currentItem(owner, reply)) throw new Error('问题已更新或已结束，请重新查看')
  const sent = await $.store.set(replyKey(reply), reply, { ifVersion: 0 })
  if (!sent.isSet) throw new Error('该版本已有回复在处理中，无需重复提交。')
  if (reply.to === me) await deliver($, reply, true)
}

export async function retry($: Api, me: string, item: Item) {
  const receipt = item.kind === 'ask' ? item.reply : undefined
  if (!receipt) return
  const key = replyKey({ ...receipt, to: item.sessionId, itemId: item.itemId, from: me })
  const owner = await $.store.get(sessionKey(item.sessionId)) as Ledger
  if (!owner || Date.now() - owner.seen >= LIVE) throw new Error('会话离线，回复将在会话恢复后送达')
  const r = await edit<Reply>($, key, r => {
    if (r?.deliveryStatus === 'pending_retry') return { ...r, deliveryStatus: 'sending', note: undefined }
  })
  if (r && r.to === me) await deliver($, r, r.from === me)
}
